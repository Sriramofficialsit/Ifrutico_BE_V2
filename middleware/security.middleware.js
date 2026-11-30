const jwt = require("jsonwebtoken");
const ActivityLog = require("../models/ActivityLog.model");
const BlockedIp = require("../models/BlockedIp.model");
const { classify, scanPayload, deviceOf, SCANNER_UA } = require("../utils/activityDescribe");

// "::ffff:1.2.3.4" -> "1.2.3.4" so the same client is always one IP
const normalizeIp = (ip = "") => String(ip).replace(/^::ffff:/i, "").trim();
const clientIp = (req) => normalizeIp(req.ip || req.socket?.remoteAddress || "");

// IPs that can never be blocked (comma-separated env), plus loopback so local dev can't lock itself out
const allowlist = () =>
  new Set(["127.0.0.1", "::1", ...String(process.env.SECURITY_IP_ALLOWLIST || "").split(",").map((s) => normalizeIp(s)).filter(Boolean)]);

// ---- Blocklist (in-memory copy of BlockedIp, refreshed from the DB) ----
let blocked = new Map(); // ip -> expiresAt (Date | null)
const refreshBlocklist = async () => {
  try {
    const rows = await BlockedIp.find({ $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }] }).select("ip expiresAt").lean();
    blocked = new Map(rows.map((r) => [r.ip, r.expiresAt]));
  } catch (e) {
    console.error("Blocklist refresh failed:", e.message);
  }
};
// Other server instances pick up changes within 30s; this one updates immediately via the controller
setInterval(refreshBlocklist, 30 * 1000).unref();
setTimeout(refreshBlocklist, 3000).unref(); // after the DB connects

const isBlocked = (ip) => {
  if (!blocked.has(ip)) return false;
  const exp = blocked.get(ip);
  if (exp && new Date(exp) <= new Date()) {
    blocked.delete(ip);
    return false;
  }
  return true;
};

// Refused requests are counted (not logged one by one) so a flood can't fill the database
const pendingHits = new Map();
setInterval(() => {
  if (!pendingHits.size) return;
  const ops = [...pendingHits].map(([ip, n]) => ({ updateOne: { filter: { ip }, update: { $inc: { hits: n }, $set: { lastHitAt: new Date() } } } }));
  pendingHits.clear();
  BlockedIp.bulkWrite(ops, { ordered: false }).catch(() => {});
}, 10 * 1000).unref();

const ipBlocker = (req, res, next) => {
  const ip = clientIp(req);
  if (!isBlocked(ip) || allowlist().has(ip)) return next();
  pendingHits.set(ip, (pendingHits.get(ip) || 0) + 1);
  res.set("Cache-Control", "no-store");
  return res.status(403).json({ success: false, message: "Access from your network has been blocked. Contact the administrator." });
};

// ---- Activity logger (buffered writes) ----
let queue = [];
const flush = () => {
  if (!queue.length) return;
  const batch = queue;
  queue = [];
  ActivityLog.insertMany(batch, { ordered: false }).catch((e) => console.error("Activity log write failed:", e.message));
};
setInterval(flush, 2000).unref();

// Query keys whose values must never be stored
const REDACT_Q = /^(t|token|sig|signature|otp|code|password|challenge|key)$/i;
const redactedPath = (url = "") => {
  const [p, qs] = url.split("?");
  if (!qs) return p.slice(0, 500);
  const parts = qs.split("&").map((kv) => {
    const [k] = kv.split("=");
    return REDACT_Q.test(decodeURIComponentSafe(k)) ? `${k}=[redacted]` : kv;
  });
  return `${p}?${parts.join("&")}`.slice(0, 500);
};
function decodeURIComponentSafe(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

// Who made the request: verifyToken's req.user, a just-issued login (req.authUser), or a valid session cookie
const actorOf = (req) => {
  if (req.user?.id) return req.user;
  if (req.authUser?.id) return req.authUser;
  const token = req.cookies?.token || req.headers.authorization?.split(" ")[1];
  if (!token) return null;
  try {
    const d = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ["HS256"] });
    return { id: String(d.id), role: d.role };
  } catch {
    return null;
  }
};

const activityLogger = (req, res, next) => {
  const started = process.hrtime.bigint();
  // Scan before mongo-sanitize removes "$" operators from the body
  req._attackSign = scanPayload(req);

  res.on("finish", () => {
    try {
      // The Security Center polls itself every few seconds — keep the admin's successful reads out of the log
      // (denied / failed attempts on it are still recorded)
      if (req.method === "GET" && res.statusCode < 400 && /^\/security(\/|$)/.test(req.originalUrl || "")) return;
      if (req.method === "OPTIONS" || req.method === "HEAD") return;

      const actor = actorOf(req);
      if (actor && !req.user) req.user = actor; // lets classify() see the role
      const ua = String(req.headers["user-agent"] || "");
      const ev = classify(req, res.statusCode);
      if (SCANNER_UA.test(ua) && !ev.tags.includes("probe")) {
        ev.tags.push("probe");
        ev.severity = ev.severity === "critical" ? "critical" : "high";
        ev.action = `Attack-scanner user agent — ${ev.action}`;
      }
      const email = typeof req.body?.email === "string" && ev.category === "auth" ? req.body.email.toLowerCase().slice(0, 120) : "";

      queue.push({
        ip: clientIp(req),
        user: actor?.id || null,
        role: actor?.role || "",
        email,
        method: req.method,
        path: redactedPath(req.originalUrl),
        status: res.statusCode,
        durationMs: Number((process.hrtime.bigint() - started) / 1000000n),
        device: deviceOf(ua),
        userAgent: ua.slice(0, 300),
        ...ev,
        createdAt: new Date(),
      });
      if (queue.length >= 200) flush();
    } catch (e) {
      console.error("Activity log failed:", e.message);
    }
  });
  next();
};

module.exports = { ipBlocker, activityLogger, refreshBlocklist, normalizeIp, clientIp, allowlist, isBlocked };

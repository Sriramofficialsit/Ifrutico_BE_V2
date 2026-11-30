// Admin Security Center: per-IP and per-user activity, threat scoring, request logs and the IP blocklist.
const router = require("express").Router();
const net = require("net");
const mongoose = require("mongoose");
const Joi = require("joi");
const ActivityLog = require("../models/ActivityLog.model");
const BlockedIp = require("../models/BlockedIp.model");
const Salesperson = require("../models/Salesperson.model");
const { verifyToken } = require("../middleware/auth.middleware");
const { authorizeRoles } = require("../middleware/role.middleware");
const { refreshBlocklist, normalizeIp, clientIp, allowlist } = require("../middleware/security.middleware");
const { STATS_GROUP, riskScore, levelOf, narrateIp, narrateUser, isPrivateIp, clean } = require("../utils/threatIntel");

router.use(verifyToken, authorizeRoles("admin"));

const fail = (res, e) => {
  console.error("Security center:", e.message);
  return res.status(500).json({ success: false, message: "Internal Server Error" });
};
const hoursOf = (req) => Math.min(720, Math.max(1, parseInt(req.query.hours) || 24));
const sinceOf = (req) => new Date(Date.now() - hoursOf(req) * 3600 * 1000);
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&").slice(0, 100);
const SEVS = ["info", "low", "medium", "high", "critical"];

const namesFor = async (ids) => {
  const valid = clean(ids).map(String).filter((id) => mongoose.Types.ObjectId.isValid(id));
  if (!valid.length) return new Map();
  const users = await Salesperson.find({ _id: { $in: valid } }).select("name email role status").lean();
  return new Map(users.map((u) => [String(u._id), u]));
};
const activeBlocks = async () => {
  const rows = await BlockedIp.find({ $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }] }).lean();
  return new Map(rows.map((r) => [r.ip, r]));
};

// Per-IP rows with risk score, names and block state (shared by overview + IP list)
const ipRows = async (since, match = {}) => {
  const [groups, blocks] = await Promise.all([
    ActivityLog.aggregate([
      { $match: { createdAt: { $gte: since }, ...match } },
      { $group: { _id: "$ip", ...STATS_GROUP } },
      { $sort: { lastSeen: -1 } },
      { $limit: 1000 },
    ]),
    activeBlocks(),
  ]);
  const names = await namesFor(groups.flatMap((g) => g.users));
  return groups.map((g) => {
    const score = riskScore(g);
    return {
      ip: g._id,
      private: isPrivateIp(g._id),
      requests: g.requests,
      writes: g.writes,
      firstSeen: g.firstSeen,
      lastSeen: g.lastSeen,
      failedLogins: g.failedLogins,
      forbidden: g.forbidden,
      probes: g.probes,
      attacks: g.attacks,
      rateLimited: g.rateLimited,
      highSev: g.highSev,
      devices: clean(g.devices),
      targetedEmails: clean(g.emails),
      users: clean(g.users).map((id) => ({ id: String(id), name: names.get(String(id))?.name || "Deleted user", role: names.get(String(id))?.role || "" })),
      score,
      level: levelOf(score),
      blocked: blocks.has(g._id),
    };
  });
};

const withNames = async (logs) => {
  const names = await namesFor(logs.map((l) => l.user));
  return logs.map((l) => ({ ...l, userName: l.user ? names.get(String(l.user))?.name || "Deleted user" : "" }));
};

// GET /security/overview?hours=24 — headline numbers, threat timeline, top risky IPs, latest alerts
router.get("/overview", async (req, res) => {
  try {
    const hours = hoursOf(req);
    const since = sinceOf(req);
    const bucket = hours <= 1 ? { unit: "minute", binSize: 5 } : hours <= 24 ? { unit: "hour", binSize: 1 } : hours <= 168 ? { unit: "hour", binSize: 6 } : { unit: "day", binSize: 1 };

    const [facet] = await ActivityLog.aggregate([
      { $match: { createdAt: { $gte: since } } },
      {
        $facet: {
          totals: [{ $group: { _id: null, ...STATS_GROUP } }],
          timeline: [
            { $group: {
              _id: { $dateTrunc: { date: "$createdAt", ...bucket, timezone: "Asia/Kolkata" } },
              total: { $sum: 1 },
              threats: { $sum: { $cond: [{ $in: ["$severity", ["high", "critical"]] }, 1, 0] } },
              warnings: { $sum: { $cond: [{ $eq: ["$severity", "medium"] }, 1, 0] } },
            } },
            { $sort: { _id: 1 } },
          ],
          categories: [{ $group: { _id: "$category", count: { $sum: 1 } } }, { $sort: { count: -1 } }],
          severities: [{ $group: { _id: "$severity", count: { $sum: 1 } } }],
          statuses: [{ $group: { _id: { $concat: [{ $substrCP: [{ $toString: "$status" }, 0, 1] }, "xx"] }, count: { $sum: 1 } } }, { $sort: { _id: 1 } }],
          alerts: [{ $match: { severity: { $in: ["medium", "high", "critical"] } } }, { $sort: { createdAt: -1 } }, { $limit: 25 }],
        },
      },
    ]);
    const [rows, blocks] = await Promise.all([ipRows(since), BlockedIp.countDocuments({ $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }] })]);
    const t = facet.totals[0] || { requests: 0, failedLogins: 0, forbidden: 0, probes: 0, attacks: 0, rateLimited: 0, users: [], ips: [] };
    const sevMap = Object.fromEntries(facet.severities.map((s) => [s._id, s.count]));
    const highRisk = rows.filter((r) => r.score >= 40 && !r.blocked);

    // Overall posture: worst unblocked source drives it
    const worst = rows.filter((r) => !r.blocked).reduce((m, r) => Math.max(m, r.score), 0);
    return res.json({
      success: true,
      data: {
        hours,
        bucketMinutes: hours <= 1 ? 5 : hours <= 24 ? 60 : hours <= 168 ? 360 : 1440,
        posture: { score: worst, level: levelOf(worst) },
        totals: {
          requests: t.requests,
          uniqueIps: clean(t.ips).length,
          activeUsers: clean(t.users).length,
          failedLogins: t.failedLogins,
          forbidden: t.forbidden,
          probes: t.probes,
          attacks: t.attacks,
          rateLimited: t.rateLimited,
          threats: (sevMap.high || 0) + (sevMap.critical || 0),
          blockedIps: blocks,
          highRiskIps: highRisk.length,
        },
        severities: SEVS.map((s) => ({ severity: s, count: sevMap[s] || 0 })),
        timeline: facet.timeline.map((b) => ({ at: b._id, total: b.total, threats: b.threats, warnings: b.warnings })),
        categories: facet.categories.map((c) => ({ category: c._id, count: c.count })),
        statuses: facet.statuses.map((s) => ({ status: s._id, count: s.count })),
        topThreats: [...rows].sort((a, b) => b.score - a.score || b.requests - a.requests).filter((r) => r.score > 0).slice(0, 8),
        alerts: await withNames(facet.alerts),
      },
    });
  } catch (e) {
    return fail(res, e);
  }
});

// GET /security/ips?hours&q&level&sort — every source IP with its risk
router.get("/ips", async (req, res) => {
  try {
    let rows = await ipRows(sinceOf(req));
    const q = String(req.query.q || "").trim().toLowerCase();
    if (q) rows = rows.filter((r) => r.ip.includes(q) || r.users.some((u) => u.name.toLowerCase().includes(q)) || r.devices.some((d) => d.toLowerCase().includes(q)));
    if (["low", "elevated", "high", "critical"].includes(req.query.level)) rows = rows.filter((r) => r.level === req.query.level);
    if (req.query.sort === "risk") rows.sort((a, b) => b.score - a.score || b.requests - a.requests);
    else if (req.query.sort === "requests") rows.sort((a, b) => b.requests - a.requests);
    return res.json({ success: true, data: rows.slice(0, 300), total: rows.length });
  } catch (e) {
    return fail(res, e);
  }
});

// GET /security/ips/:ip?hours — dossier: analyst assessment, accounts, top actions, recent events
router.get("/ips/:ip", async (req, res) => {
  try {
    const ip = normalizeIp(req.params.ip);
    if (!net.isIP(ip)) return res.status(400).json({ success: false, message: "Invalid IP address" });
    const since = sinceOf(req);
    const match = { ip, createdAt: { $gte: since } };

    const [[stats], topActions, probeSamples, attackKinds, events, block] = await Promise.all([
      ActivityLog.aggregate([{ $match: match }, { $group: { _id: null, ...STATS_GROUP } }]),
      ActivityLog.aggregate([{ $match: match }, { $group: { _id: "$action", count: { $sum: 1 }, last: { $max: "$createdAt" } } }, { $sort: { count: -1 } }, { $limit: 12 }]),
      ActivityLog.distinct("path", { ...match, tags: "probe" }),
      ActivityLog.aggregate([{ $match: { ...match, tags: "attack" } }, { $group: { _id: { $arrayElemAt: [{ $split: ["$action", " detected"] }, 0] } } }]),
      ActivityLog.find(match).sort({ createdAt: -1 }).limit(150).lean(),
      BlockedIp.findOne({ ip }).lean(),
    ]);
    if (!stats) {
      return res.json({ success: true, data: { ip, private: isPrivateIp(ip), empty: true, blocked: block || null, events: [] } });
    }
    const names = await namesFor(stats.users);
    const accounts = clean(stats.users).map((id) => {
      const u = names.get(String(id));
      return { id: String(id), name: u?.name || "Deleted user", email: u?.email || "", role: u?.role || "", status: u?.status || "" };
    });
    const assessment = narrateIp({
      ip,
      stats,
      names: accounts.map((a) => `${a.name} (${a.role || "?"})`),
      probeSamples: probeSamples.slice(0, 6).map((p) => p.split("?")[0]),
      attackKinds: attackKinds.map((a) => a._id),
      blocked: !!block,
    });
    return res.json({
      success: true,
      data: {
        ip,
        private: isPrivateIp(ip),
        stats: { ...stats, devices: clean(stats.devices), emails: clean(stats.emails), users: undefined, ips: undefined },
        accounts,
        assessment,
        topActions: topActions.map((a) => ({ action: a._id, count: a.count, last: a.last })),
        events: await withNames(events),
        blocked: block || null,
        isYou: ip === clientIp(req),
      },
    });
  } catch (e) {
    return fail(res, e);
  }
});

// GET /security/users?hours — every account with its activity and risk in the window
router.get("/users", async (req, res) => {
  try {
    const since = sinceOf(req);
    const [users, groups] = await Promise.all([
      Salesperson.find().select("name email role status").lean(),
      ActivityLog.aggregate([
        { $match: { createdAt: { $gte: since }, user: { $ne: null } } },
        { $group: { _id: "$user", ...STATS_GROUP } },
      ]),
    ]);
    const byUser = new Map(groups.map((g) => [String(g._id), g]));
    const data = users.map((u) => {
      const g = byUser.get(String(u._id));
      const score = g ? riskScore({ ...g, emails: [] }) : 0;
      return {
        id: String(u._id), name: u.name, email: u.email, role: u.role, status: u.status,
        requests: g?.requests || 0, writes: g?.writes || 0, lastSeen: g?.lastSeen || null,
        ips: clean(g?.ips), devices: clean(g?.devices), forbidden: g?.forbidden || 0, failedLogins: g?.failedLogins || 0,
        score, level: levelOf(score),
      };
    }).sort((a, b) => new Date(b.lastSeen || 0) - new Date(a.lastSeen || 0));
    return res.json({ success: true, data });
  } catch (e) {
    return fail(res, e);
  }
});

const SENSITIVE_RE = /^(Deleted|Exported|Created a (admin|staff) account|Changed a team|Changed an account password|Changed billing|Changed shop|Sent an email campaign|Blocked IP|Unblocked IP|Bulk-transferred)/;

// GET /security/users/:id?hours — per-person dossier
router.get("/users/:id", async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ success: false, message: "Invalid user" });
    const uid = new mongoose.Types.ObjectId(req.params.id);
    const user = await Salesperson.findById(uid).select("name email role status").lean();
    if (!user) return res.status(404).json({ success: false, message: "User not found" });
    const since = sinceOf(req);
    const match = { user: uid, createdAt: { $gte: since } };
    const prior = new Date(since.getTime() - 30 * 24 * 3600 * 1000);

    const [[stats], topActions, priorIps, [off], events, ipBreakdown] = await Promise.all([
      ActivityLog.aggregate([{ $match: match }, { $group: { _id: null, ...STATS_GROUP } }]),
      ActivityLog.aggregate([{ $match: match }, { $group: { _id: "$action", count: { $sum: 1 }, last: { $max: "$createdAt" } } }, { $sort: { count: -1 } }, { $limit: 40 }]),
      ActivityLog.distinct("ip", { user: uid, createdAt: { $gte: prior, $lt: since } }),
      ActivityLog.aggregate([
        { $match: { ...match, action: { $ne: "Session check" } } },
        { $project: { h: { $hour: { date: "$createdAt", timezone: "Asia/Kolkata" } } } },
        { $match: { h: { $lt: 5 } } },
        { $count: "n" },
      ]),
      ActivityLog.find(match).sort({ createdAt: -1 }).limit(150).lean(),
      ActivityLog.aggregate([{ $match: match }, { $group: { _id: { ip: "$ip", device: "$device" }, count: { $sum: 1 }, last: { $max: "$createdAt" } } }, { $sort: { last: -1 } }, { $limit: 20 }]),
    ]);
    if (!stats) return res.json({ success: true, data: { user, empty: true, events: [] } });

    const actions = topActions.map((a) => ({ action: a._id, count: a.count, last: a.last }));
    const priorSet = new Set(priorIps);
    // Only meaningful when there is history to compare against
    const newIps = priorIps.length ? clean(stats.ips).filter((ip) => !priorSet.has(ip)) : [];
    const assessment = narrateUser({
      user,
      stats,
      topActions: actions,
      newIps,
      offHours: off?.n || 0,
      sensitive: actions.filter((a) => SENSITIVE_RE.test(a.action)).slice(0, 6),
    });
    const blocks = await activeBlocks();
    return res.json({
      success: true,
      data: {
        user: { ...user, id: String(user._id) },
        stats: { ...stats, ips: clean(stats.ips), devices: clean(stats.devices), users: undefined, emails: undefined },
        assessment,
        topActions: actions.slice(0, 15),
        sources: ipBreakdown.map((b) => ({ ip: b._id.ip, device: b._id.device, count: b.count, last: b.last, newIp: newIps.includes(b._id.ip), blocked: blocks.has(b._id.ip) })),
        events: await withNames(events),
      },
    });
  } catch (e) {
    return fail(res, e);
  }
});

// GET /security/logs?page&limit&ip&user&minSeverity&category&q&hours&after — raw event log
router.get("/logs", async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit) || 50));
    const filter = { createdAt: { $gte: sinceOf(req) } };
    const after = new Date(req.query.after);
    if (req.query.after && !isNaN(after)) filter.createdAt = { $gt: after };
    if (req.query.ip) filter.ip = normalizeIp(String(req.query.ip));
    if (req.query.user) {
      if (!mongoose.Types.ObjectId.isValid(String(req.query.user))) return res.status(400).json({ success: false, message: "Invalid user" });
      filter.user = new mongoose.Types.ObjectId(String(req.query.user));
    }
    const minIdx = SEVS.indexOf(String(req.query.minSeverity || ""));
    if (minIdx > 0) filter.severity = { $in: SEVS.slice(minIdx) };
    if (req.query.category) filter.category = String(req.query.category).slice(0, 30);
    if (req.query.hideNoise === "1") filter.action = { $ne: "Session check" };
    if (req.query.q) {
      const re = new RegExp(escapeRe(req.query.q), "i");
      filter.$or = [{ action: re }, { path: re }, { ip: re }, { device: re }, { email: re }];
    }
    const [logs, total] = await Promise.all([
      ActivityLog.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      ActivityLog.countDocuments(filter),
    ]);
    return res.json({ success: true, data: await withNames(logs), pagination: { page, totalPages: Math.max(1, Math.ceil(total / limit)), total } });
  } catch (e) {
    return fail(res, e);
  }
});

// ---- Blocklist ----
router.get("/blocks", async (req, res) => {
  try {
    const rows = await BlockedIp.find({ $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }] }).sort({ createdAt: -1 }).lean();
    return res.json({ success: true, data: rows });
  } catch (e) {
    return fail(res, e);
  }
});

const blockSchema = Joi.object({
  ip: Joi.string().trim().max(64).required(),
  reason: Joi.string().trim().max(300).allow(""),
  hours: Joi.number().integer().min(0).max(24 * 365).default(0), // 0 = until removed
});

router.post("/blocks", async (req, res) => {
  try {
    const { error, value } = blockSchema.validate(req.body);
    if (error) return res.status(400).json({ success: false, message: error.details[0].message });
    const ip = normalizeIp(value.ip);
    if (!net.isIP(ip)) return res.status(400).json({ success: false, message: "Enter a valid IPv4 or IPv6 address" });
    if (ip === clientIp(req)) return res.status(400).json({ success: false, message: "That is your own current IP — blocking it would lock you out" });
    if (allowlist().has(ip)) return res.status(400).json({ success: false, message: "This IP is on the server allowlist and can't be blocked" });

    const me = await Salesperson.findById(req.user.id).select("name").lean();
    const row = await BlockedIp.findOneAndUpdate(
      { ip },
      {
        $set: {
          reason: value.reason || "",
          blockedBy: req.user.id,
          blockedByName: me?.name || "",
          expiresAt: value.hours ? new Date(Date.now() + value.hours * 3600 * 1000) : null,
        },
        $setOnInsert: { hits: 0 },
      },
      { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
    ).lean();
    await refreshBlocklist();
    return res.json({ success: true, message: `${ip} blocked`, data: row });
  } catch (e) {
    return fail(res, e);
  }
});

router.delete("/blocks/:ip", async (req, res) => {
  try {
    const ip = normalizeIp(req.params.ip);
    const r = await BlockedIp.deleteOne({ ip });
    await refreshBlocklist();
    if (!r.deletedCount) return res.status(404).json({ success: false, message: "That IP is not blocked" });
    return res.json({ success: true, message: `${ip} unblocked` });
  } catch (e) {
    return fail(res, e);
  }
});

module.exports = router;

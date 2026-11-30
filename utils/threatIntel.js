// Risk scoring and analyst-style write-ups for the Security Center.
// Input "stats" objects come from the $group stage in STATS_GROUP below.

const has = (tag) => ({ $sum: { $cond: [{ $in: [tag, "$tags"] }, 1, 0] } });

const STATS_GROUP = {
  requests: { $sum: 1 },
  firstSeen: { $min: "$createdAt" },
  lastSeen: { $max: "$createdAt" },
  writes: { $sum: { $cond: [{ $ne: ["$method", "GET"] }, 1, 0] } },
  failedLogins: has("failed_login"),
  forbidden: has("forbidden"),
  probes: has("probe"),
  attacks: has("attack"),
  rateLimited: has("rate_limited"),
  serverErrors: has("server_error"),
  unauthenticated: has("unauthenticated"),
  highSev: { $sum: { $cond: [{ $in: ["$severity", ["high", "critical"]] }, 1, 0] } },
  users: { $addToSet: "$user" },
  ips: { $addToSet: "$ip" },
  devices: { $addToSet: "$device" },
  emails: { $addToSet: "$email" },
};

const clean = (arr) => (arr || []).filter((x) => x !== null && x !== undefined && x !== "");

const riskScore = (s) => {
  const targeted = clean(s.emails).length;
  const minutes = Math.max(1, (new Date(s.lastSeen) - new Date(s.firstSeen)) / 60000);
  const rate = s.requests / minutes;
  let score =
    s.failedLogins * 8 +
    s.forbidden * 12 +
    s.probes * 15 +
    s.attacks * 35 +
    s.rateLimited * 6 +
    s.unauthenticated * 2 +
    Math.min(s.serverErrors, 10);
  if (targeted >= 3 && s.failedLogins >= 3) score += 20; // many accounts from one source
  if (rate > 60 && s.requests > 120) score += 15; // machine-speed traffic
  if (clean(s.devices).some((d) => /Attack scanner/.test(d))) score += 25;
  return Math.min(100, Math.round(score));
};

const levelOf = (score) => (score >= 70 ? "critical" : score >= 40 ? "high" : score >= 15 ? "elevated" : "low");

const isPrivateIp = (ip = "") =>
  /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|::1$|fc|fd|fe80)/i.test(ip);

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const when = (d) => new Date(d).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const list = (arr, n = 3) => {
  const a = clean(arr);
  return a.length <= n ? a.join(", ") : `${a.slice(0, n).join(", ")} +${a.length - n} more`;
};

// Analyst write-up for one IP. ctx: { ip, stats, names: [user names], probeSamples, attackKinds, blocked }
const narrateIp = ({ ip, stats: s, names, probeSamples = [], attackKinds = [], blocked }) => {
  const score = riskScore(s);
  const level = levelOf(score);
  const findings = [];
  const targeted = clean(s.emails);
  const minutes = Math.max(1, Math.round((new Date(s.lastSeen) - new Date(s.firstSeen)) / 60000));

  findings.push({
    level: "info",
    text: `Source ${ip} (${isPrivateIp(ip) ? "private / internal network" : "public internet"}) first seen ${when(s.firstSeen)}, last seen ${when(s.lastSeen)} IST. ${plural(s.requests, "request")} over ~${plural(minutes, "minute")}, ${s.writes} of them state-changing.`,
  });
  findings.push({
    level: "info",
    text: names.length
      ? `Authenticated as ${list(names)}. Client fingerprint: ${list(s.devices)}.`
      : `Never authenticated — all traffic is anonymous. Client fingerprint: ${list(s.devices)}.`,
  });
  if (names.length > 1) {
    findings.push({ level: "medium", text: `${names.length} different accounts used from this one address — shared device, office NAT, or account sharing. Verify with the staff involved.` });
  }
  if (s.failedLogins) {
    const pattern =
      targeted.length >= 3 ? "password spraying / credential stuffing (many accounts, one source)"
      : s.failedLogins >= 5 ? "a password brute-force against a single account"
      : "likely mistyped passwords";
    findings.push({
      level: s.failedLogins >= 5 || targeted.length >= 3 ? "high" : "low",
      text: `${plural(s.failedLogins, "failed sign-in / OTP attempt")}${targeted.length ? ` targeting ${list(targeted)}` : ""}. Pattern consistent with ${pattern}.`,
    });
  }
  if (s.probes) {
    findings.push({
      level: "high",
      text: `${plural(s.probes, "reconnaissance probe")} for files and admin panels that don't exist on this app${probeSamples.length ? ` (e.g. ${list(probeSamples, 4)})` : ""}. This is automated vulnerability scanning.`,
    });
  }
  if (s.attacks) {
    findings.push({ level: "critical", text: `${plural(s.attacks, "request")} carried exploit payloads: ${list(attackKinds, 4)}. Input sanitisation neutralised them, but intent is hostile.` });
  }
  if (s.forbidden) {
    findings.push({ level: "high", text: `${plural(s.forbidden, "attempt")} to reach endpoints above this session's privilege (HTTP 403) — possible privilege-escalation testing or a tampered client.` });
  }
  if (s.rateLimited) findings.push({ level: "medium", text: `Tripped rate limiting ${plural(s.rateLimited, "time")} — traffic volume beyond normal human use.` });
  if (s.unauthenticated >= 5) findings.push({ level: "low", text: `${s.unauthenticated} calls to protected endpoints without a valid session (expired login or endpoint enumeration).` });
  if (s.requests / minutes > 60 && s.requests > 120) findings.push({ level: "medium", text: `Sustained ~${Math.round(s.requests / minutes)} requests/minute — machine-speed traffic.` });

  const verdict = level === "critical" ? "MALICIOUS" : level === "high" ? "LIKELY MALICIOUS" : level === "elevated" ? "SUSPICIOUS" : "BENIGN";
  const recommendation = blocked
    ? "Already blocked. Keep the block unless this is a known staff network."
    : level === "critical" || level === "high"
      ? names.length
        ? "Block this IP and reset the passwords of the accounts used from it; confirm with the staff whether they were travelling or on a new network."
        : "Block this IP. No legitimate user has signed in from it."
      : level === "elevated"
        ? "Monitor. Block if failed sign-ins or probes continue."
        : "No action needed — normal operational traffic.";

  return { score, level, verdict, recommendation, findings };
};

// Analyst write-up for one account. ctx: { user, stats, topActions, newIps, offHours, deniedSamples }
const narrateUser = ({ user, stats: s, topActions = [], newIps = [], offHours = 0, sensitive = [] }) => {
  const score = riskScore({ ...s, emails: [] });
  const findings = [];
  const ips = clean(s.ips);

  findings.push({
    level: "info",
    text: `${user.name} (${user.role}, account ${user.status}) — ${plural(s.requests, "action")} between ${when(s.firstSeen)} and ${when(s.lastSeen)} IST, from ${plural(ips.length, "IP address", "IP addresses")} (${list(ips)}) on ${list(s.devices)}.`,
  });
  const work = topActions.filter((a) => a.action !== "Session check" && !/^(Access denied|Unauthenticated|Rate limit)/.test(a.action)).slice(0, 6);
  if (work.length) findings.push({ level: "info", text: `Main activity: ${work.map((a) => `${a.action.toLowerCase()} ×${a.count}`).join("; ")}.` });
  if (sensitive.length) findings.push({ level: "low", text: `Sensitive operations: ${sensitive.map((a) => `${a.action} ×${a.count}`).join("; ")}.` });
  if (newIps.length) findings.push({ level: "medium", text: `Signed in from ${plural(newIps.length, "new IP address", "new IP addresses")} not seen for this account in the previous 30 days: ${list(newIps)}.` });
  if (offHours) findings.push({ level: offHours >= 10 ? "medium" : "low", text: `${plural(offHours, "action")} between midnight and 5 AM IST — outside normal shop hours.` });
  if (s.forbidden) findings.push({ level: "high", text: `${plural(s.forbidden, "attempt")} to use admin-only functions this account isn't allowed to (HTTP 403). Possible privilege-escalation attempt or tampered client.` });
  if (s.failedLogins) findings.push({ level: s.failedLogins >= 5 ? "high" : "low", text: `${plural(s.failedLogins, "failed sign-in / OTP attempt")} on this account.` });
  if (s.attacks || s.probes) findings.push({ level: "critical", text: `Exploit payloads or scanner probes were sent while signed in as this account — treat the account as compromised.` });

  let level = levelOf(score);
  if (newIps.length && level === "low") level = "elevated";
  if (s.forbidden >= 3 && (level === "low" || level === "elevated")) level = "high"; // repeated privilege violations
  const verdict = level === "critical" ? "COMPROMISE SUSPECTED" : level === "high" ? "INVESTIGATE" : level === "elevated" ? "REVIEW" : "NORMAL";
  const recommendation =
    level === "critical" ? "Deactivate the account, reset its password and block the IPs involved."
    : level === "high" ? "Talk to the user about the denied actions; reset the password if they don't recognise them."
    : level === "elevated" ? "Confirm the new location / late-night activity with the user."
    : "No action needed — activity matches the user's role.";
  return { score, level, verdict, recommendation, findings };
};

module.exports = { STATS_GROUP, riskScore, levelOf, narrateIp, narrateUser, isPrivateIp, clean };

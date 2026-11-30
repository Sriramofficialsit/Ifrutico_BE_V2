// Turns one finished API request into a security event: a plain-English action, a category,
// a severity and threat tags. Used by middleware/security.middleware.js.

const SEVERITY_RANK = { info: 0, low: 1, medium: 2, high: 3, critical: 4 };
const maxSev = (a, b) => (SEVERITY_RANK[b] > SEVERITY_RANK[a] ? b : a);

// Short, safe snippets of request fields (never passwords / OTPs / tokens)
const clip = (v, n = 60) => (typeof v === "string" || typeof v === "number" ? String(v).trim().slice(0, n) : "");
const q = (v) => (clip(v) ? ` "${clip(v)}"` : "");

// Paths that only a scanner / attacker asks for on this app
const PROBE_RE = /(\.env|\.git|\.svn|\.ds_store|wp-admin|wp-login|wp-content|wp-includes|xmlrpc|phpmyadmin|pma\b|\.php|\.asp|\.jsp|cgi-bin|\/etc\/passwd|\/proc\/self|actuator|server-status|\.aws|\.ssh|id_rsa|config\.(json|yml|yaml)|backup|\.sql\b|\.bak\b|\/admin\.|\/console|\/solr|\/boaform|\/hnap1|\/vendor\/phpunit)/i;

// Payload signatures (URL + body) of common injection attacks
const ATTACK_SIGNS = [
  [/<\s*script|javascript:|onerror\s*=|onload\s*=|<\s*iframe|<\s*svg[^>]*on\w+\s*=/i, "Cross-site scripting (XSS) payload"],
  [/\bunion\b[\s\S]{0,40}\bselect\b|\bor\b\s+'?1'?\s*=\s*'?1|\bsleep\s*\(\s*\d+\s*\)|;\s*drop\s+table|information_schema|\bbenchmark\s*\(/i, "SQL injection payload"],
  [/["']?\$(where|ne|gt|gte|lt|regex|expr|function|accumulator)["']?\s*:/i, "NoSQL operator injection"],
  [/\.\.\/|\.\.\\|%2e%2e(%2f|\/|%5c)/i, "Path traversal attempt"],
  [/\$\{jndi:|\$\{env:/i, "Log4Shell / JNDI lookup payload"],
  [/;\s*(cat|wget|curl|bash|sh|nc)\s|\|\s*(bash|sh)\b|`[^`]*(wget|curl)[^`]*`/i, "OS command injection payload"],
];

// Scan the URL and (a size-capped copy of) the body before sanitisation strips the evidence
const SECRET_KEYS = /pass(word)?|otp|token|secret|challenge|code$/i;
const scanPayload = (req) => {
  let body = "";
  try {
    body = JSON.stringify(req.body || {}, (k, v) => (k && SECRET_KEYS.test(k) ? undefined : v)).slice(0, 4000);
  } catch { /* unserialisable body: URL scan only */ }
  let url = req.originalUrl || "";
  try { url = decodeURIComponent(url); } catch { /* malformed encoding is itself odd; scan raw */ }
  const hay = `${url}\n${body}`;
  const hit = ATTACK_SIGNS.find(([re]) => re.test(hay));
  return hit ? hit[1] : null;
};

// [method, path regex, category, describe(body, match, status) | string]
const ROUTES = [
  // Auth
  ["POST", /^\/login-password$/, "auth", (b, m, s) =>
    s === 200 ? `Password accepted for ${clip(b.email) || "an account"} — OTP challenge issued`
    : s === 401 ? `Failed sign-in: wrong credentials for ${clip(b.email) || "unknown account"}`
    : s === 423 ? `Sign-in refused: account ${clip(b.email)} is locked after repeated failures`
    : s === 403 ? `Sign-in refused: deactivated account ${clip(b.email)}`
    : `Sign-in attempt for ${clip(b.email) || "unknown account"}`],
  ["POST", /^\/login-verify$/, "auth", (b, m, s) => (s === 200 ? "Completed sign-in (OTP verified) — new session started" : "Entered a wrong or expired sign-in OTP")],
  ["POST", /^\/login-resend$/, "auth", "Requested a new sign-in OTP"],
  ["POST", /^\/logout$/, "session", "Signed out"],
  ["GET", /^\/me$/, "session", "Session check"],
  ["POST", /^\/forgot-password$/, "auth", (b) => `Requested a password-reset OTP for ${clip(b.email) || "an account"}`],
  ["POST", /^\/verify-forgot-otp$/, "auth", (b, m, s) => (s === 200 ? "Verified password-reset OTP" : "Entered a wrong password-reset OTP")],
  ["POST", /^\/reset-password$/, "auth", (b, m, s) => (s === 200 ? `Reset the account password for ${clip(b.email) || "an account"}` : "Failed password reset")],
  ["GET", /^\/login-activity/, "admin", "Reviewed login activity"],

  // Billing
  ["POST", /^\/bill\/add$/, "sales", (b) => `Created a ${clip(b.billType) || "retail"} bill${b.customerName ? ` for ${clip(b.customerName, 40)}` : ""}`],
  ["DELETE", /^\/bill\/[^/]+$/, "sales", "Deleted a bill (stock returned)"],
  ["GET", /^\/bill\/[^/]+\/pdf$/, "sales", "Downloaded an invoice PDF"],
  ["GET", /^\/bill\/report/, "data", "Exported a sales report"],
  ["GET", /^\/bill\/(fetch|monthly|stats|analytics|branch-analytics)/, "sales", "Viewed sales / billing data"],
  ["GET", /^\/bill\/[^/]+$/, "sales", "Opened a bill"],

  // Stock
  ["POST", /^\/product\/add$/, "stock", (b) => `Added product${q(b.itemName)}${b.sku ? ` (SKU ${clip(b.sku, 30)})` : ""}`],
  ["PUT", /^\/product\/update\/([^/]+)$/, "stock", (b, m) => `Edited product ${clip(decodeURIComponent(m[1]), 30)}`],
  ["DELETE", /^\/product\/delete\/([^/]+)$/, "stock", (b, m) => `Deleted product ${clip(decodeURIComponent(m[1]), 30)}`],
  ["POST", /^\/product\/restock$/, "stock", (b) => `Added stock to ${clip(b.sku, 30) || "a product"}`],
  ["POST", /^\/product\/transfer-bulk$/, "stock", "Bulk-transferred stock between central and a branch"],
  ["POST", /^\/product\/transfer$/, "stock", (b) => `Transferred stock of ${clip(b.sku, 30) || "a product"} (${b.direction === "to_central" ? "branch → central" : "central → branch"})`],
  ["GET", /^\/product/, "stock", "Viewed stock list"],

  // Team / accounts (privileged)
  ["POST", /^\/sales\/add$/, "admin", (b) => `Created a ${clip(b.role, 10) || "staff"} account for ${clip(b.email) || "a new user"}`],
  ["PUT", /^\/sales\/update\//, "admin", "Changed a team member's account (role / status / details)"],
  ["DELETE", /^\/sales\/delete\//, "admin", "Deleted a team member account"],
  ["PUT", /^\/sales\/change-password$/, "admin", "Changed an account password"],
  ["GET", /^\/sales/, "admin", "Viewed team / branch accounts"],

  // Customer data (PII)
  ["GET", /^\/customers\/report/, "data", "Exported the customer report (personal data)"],
  ["GET", /^\/customers/, "data", "Looked up customer records"],

  // Marketing
  ["POST", /^\/campaigns\/[^/]+\/send$/, "marketing", "Sent an email campaign to customers"],
  ["POST", /^\/campaigns\/[^/]+\/test$/, "marketing", "Sent a test campaign email"],
  ["GET", /^\/campaigns\/unsubscribe/, "public", "Customer unsubscribed from marketing emails"],
  [null, /^\/campaigns/, "marketing", "Worked on email campaigns"],
  ["POST", /^\/coupons\/validate$/, "sales", (b) => `Checked coupon${q(b.code)}`],
  [null, /^\/coupons/, "marketing", "Managed coupons"],

  // Settings & records
  [null, /^\/billing-config/, "admin", (b, m, s, method) => (method === "GET" ? "Read billing configuration" : "Changed billing configuration")],
  [null, /^\/settings/, "admin", (b, m, s, method) => (method === "GET" ? "Read shop settings" : "Changed shop settings")],
  [null, /^\/records/, "data", (b, m, s, method) => (method === "GET" ? "Viewed record sheets" : "Edited record sheets")],

  // Public website forms + their admin views
  ["POST", /^\/(menu-leads|order-leads|dealership-leads)$/, "public", (b, m) => `Submitted a ${m[1].replace("-leads", "")} enquiry from the website`],
  ["POST", /^\/testimonials$/, "public", "Submitted a review from the website"],
  ["GET", /^\/testimonials\/approved/, "public", "Website loaded public reviews"],
  [null, /^\/(menu-leads|order-leads|dealership-leads|testimonials)/, "admin", (b, m, s, method) => `${method === "GET" ? "Viewed" : method === "DELETE" ? "Deleted" : "Updated"} website ${m[1].replace("-", " ")}`],

  // Security Center itself
  ["POST", /^\/security\/blocks$/, "security", (b) => `Blocked IP ${clip(b.ip, 64)}${b.reason ? ` — ${clip(b.reason, 80)}` : ""}`],
  ["DELETE", /^\/security\/blocks\/([^/]+)$/, "security", (b, m) => `Unblocked IP ${clip(decodeURIComponent(m[1]), 64)}`],
  ["GET", /^\/security/, "security", "Viewed the Security Center"],

  ["GET", /^\/$/, "system", "Health check"],
];

// Requests whose route needs a login (used to tell "expired session" from "probing")
const PUBLIC_PATHS = /^\/(login-password|login-verify|login-resend|logout|forgot-password|verify-forgot-otp|reset-password|menu-leads$|order-leads$|dealership-leads$|testimonials$|testimonials\/approved|campaigns\/unsubscribe|campaigns\/logo\.png|$)/;

const VERBS = { GET: "Requested", POST: "Submitted to", PUT: "Updated", PATCH: "Updated", DELETE: "Deleted at" };

// req: the finished request. Returns { category, action, severity, tags }.
const classify = (req, status) => {
  const pathname = (req.originalUrl || "").split("?")[0] || "/";
  const method = req.method;
  const body = req.body && typeof req.body === "object" ? req.body : {};

  let category = "system";
  let action = "";
  for (const [m, re, cat, desc] of ROUTES) {
    if (m && m !== method) continue;
    const match = pathname.match(re);
    if (!match) continue;
    category = cat;
    action = typeof desc === "function" ? desc(body, match, status, method) : desc;
    break;
  }
  if (!action) action = `${VERBS[method] || method} ${pathname}`;

  let severity = "info";
  const tags = [];
  const role = req.user?.role || "";

  // Sensitive but legitimate actions are worth surfacing
  if (status < 400) {
    if (category === "admin" && method !== "GET") severity = "low";
    if (category === "security" && method !== "GET") severity = "low";
    if (/Deleted|Exported/.test(action)) severity = maxSev(severity, "low");
    if (/Created a admin account|Changed an account password|Reset the account password/.test(action)) severity = maxSev(severity, "medium");
  }

  if (status === 401) {
    if (category === "auth" && method === "POST") {
      tags.push("failed_login");
      severity = maxSev(severity, "medium");
    } else if (!PUBLIC_PATHS.test(pathname)) {
      tags.push("unauthenticated");
      severity = maxSev(severity, "low");
      action = `Unauthenticated request blocked: ${action}`;
    }
  } else if (status === 400 && category === "auth" && /OTP|code/i.test(action)) {
    tags.push("failed_login");
    severity = maxSev(severity, "medium");
  } else if (status === 403) {
    tags.push("forbidden");
    severity = maxSev(severity, role === "staff" ? "high" : "medium");
    action = `Access denied${role ? ` (${role} account)` : ""}: ${action}`;
  } else if (status === 423) {
    tags.push("failed_login");
    severity = maxSev(severity, "high");
  } else if (status === 429) {
    tags.push("rate_limited");
    severity = maxSev(severity, category === "auth" ? "high" : "medium");
    action = `Rate limit tripped${category === "auth" ? " (possible brute force)" : ""}: ${action}`;
  } else if (status === 404) {
    if (PROBE_RE.test(pathname)) {
      tags.push("probe");
      category = "recon";
      severity = maxSev(severity, "high");
      action = `Vulnerability-scanner probe for ${clip(pathname, 80)}`;
    } else if (action.startsWith(VERBS[method] || method)) {
      severity = maxSev(severity, "low");
      action = `Requested unknown endpoint ${clip(pathname, 80)}`;
    }
  } else if (status >= 500) {
    tags.push("server_error");
    category = category === "system" ? "error" : category;
    severity = maxSev(severity, "medium");
    action = `Server error while handling: ${action}`;
  }

  if (req._attackSign) {
    tags.push("attack");
    category = "attack";
    severity = "critical";
    action = `${req._attackSign} detected — ${action}`;
  }

  return { category, action: action.slice(0, 300), severity, tags };
};

const SCANNER_UA = /sqlmap|nikto|nmap|masscan|zgrab|nuclei|acunetix|wpscan|dirbuster|gobuster|ffuf|burp|openvas|nessus|qualys/i;

// "Chrome on Windows" style label
const deviceOf = (ua = "") => {
  if (!ua) return "No user agent";
  if (SCANNER_UA.test(ua)) return "Attack scanner";
  if (/curl|wget|python-requests|httpie|go-http-client|axios|node-fetch|postmanruntime|insomnia|okhttp|java\//i.test(ua)) return `Script / tool (${ua.split(/[\s/]/)[0].slice(0, 30)})`;
  if (/bot|crawler|spider|slurp|bingpreview|facebookexternalhit/i.test(ua)) return "Bot / crawler";
  const browser = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "Unknown browser";
  const os = /Windows/.test(ua) ? "Windows" : /Android/.test(ua) ? "Android" : /iPhone|iPad|iOS/.test(ua) ? "iOS" : /Mac OS X/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "Unknown OS";
  return `${browser} on ${os}`;
};

module.exports = { classify, scanPayload, deviceOf, SCANNER_UA, SEVERITY_RANK };

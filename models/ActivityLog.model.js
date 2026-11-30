const mongoose = require("mongoose");

// One row per API request: who (IP / user / device), what (method, path, a plain-English description),
// how it ended (status) and how risky it looks (severity + tags). Read by the admin Security Center.
const ActivityLogSchema = new mongoose.Schema(
  {
    ip: { type: String, default: "" },
    user: { type: mongoose.Schema.Types.ObjectId, ref: "SalesPerson", default: null },
    role: { type: String, default: "" }, // admin | staff | "" (anonymous)
    email: { type: String, default: "" }, // account targeted by a login / reset attempt (never a password)
    method: { type: String, default: "" },
    path: { type: String, default: "" }, // path + query with secrets redacted
    status: { type: Number, default: 0 },
    durationMs: { type: Number, default: 0 },
    device: { type: String, default: "" },
    userAgent: { type: String, default: "" },
    category: { type: String, default: "system" }, // auth, session, sales, stock, admin, data, marketing, public, security, recon, attack, error
    action: { type: String, default: "" }, // human description, e.g. "Created a retail bill"
    severity: { type: String, enum: ["info", "low", "medium", "high", "critical"], default: "info" },
    tags: { type: [String], default: [] }, // failed_login, forbidden, probe, attack, rate_limited, server_error, unauthenticated
    createdAt: { type: Date, default: Date.now },
  },
  { versionKey: false }
);

ActivityLogSchema.index({ createdAt: -1 });
ActivityLogSchema.index({ ip: 1, createdAt: -1 });
ActivityLogSchema.index({ user: 1, createdAt: -1 });
ActivityLogSchema.index({ severity: 1, createdAt: -1 });
// Keep 90 days of request history
ActivityLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 90 });

module.exports = mongoose.model("ActivityLog", ActivityLogSchema);

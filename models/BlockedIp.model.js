const mongoose = require("mongoose");

// IPs refused at the door (403 before any route runs). expiresAt = null means blocked until removed.
const BlockedIpSchema = new mongoose.Schema(
  {
    ip: { type: String, required: true, unique: true, trim: true },
    reason: { type: String, default: "", maxlength: 300 },
    blockedBy: { type: mongoose.Schema.Types.ObjectId, ref: "SalesPerson", default: null },
    blockedByName: { type: String, default: "" },
    expiresAt: { type: Date, default: null },
    hits: { type: Number, default: 0 }, // requests refused since the block
    lastHitAt: { type: Date, default: null },
  },
  { timestamps: true, versionKey: false }
);

// Timed blocks drop out on their own
BlockedIpSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, partialFilterExpression: { expiresAt: { $type: "date" } } });

module.exports = mongoose.model("BlockedIp", BlockedIpSchema);

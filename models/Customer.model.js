const mongoose = require("mongoose");

// Customer profile, saved/updated automatically every time a bill is created.
// Order counts, revenue and invoices are NOT stored here: they are computed from Bill so they can never drift.
const CustomerSchema = new mongoose.Schema(
  {
    mobile: {
      type: String,
      required: true,
      unique: true,
      match: /^[0-9]{10}$/,
    },
    name: { type: String, required: true, trim: true, maxlength: 100 },
    email: { type: String, trim: true, lowercase: true, maxlength: 150 },
    // Set by the unsubscribe link in campaign emails; such customers never get campaigns again
    marketingOptOut: { type: Boolean, default: false },
    // Printed loyalty card: its QR opens /card/<cardToken> (public purchase history, invoices and offers).
    // Re-issuing a card replaces the token, so a lost card's QR stops working.
    cardToken: { type: String },
    cardNumber: { type: String },
    cardIssuedAt: { type: Date },
    gstNumber: {
      type: String,
      trim: true,
      uppercase: true,
      maxlength: 30,
    },
  },
  { timestamps: true }
);

CustomerSchema.index({ name: 1 });
CustomerSchema.index({ cardToken: 1 }, { unique: true, sparse: true });
CustomerSchema.index({ cardNumber: 1 }, { unique: true, sparse: true });

module.exports = mongoose.model("Customer", CustomerSchema);

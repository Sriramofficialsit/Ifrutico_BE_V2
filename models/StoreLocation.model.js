const mongoose = require("mongoose");

// Branch / location shown on the public landing page ("Our Branches" section).
// Not to be confused with branch *accounts* (Salesperson users) used for billing.
const storeLocationSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  kind: { type: String, enum: ["outlet", "sourcing"], default: "outlet" },
  area: { type: String, trim: true, default: "" },     // locality, e.g. "Anna Nagar"
  city: { type: String, trim: true, default: "" },     // e.g. "Trichy"
  address: { type: String, trim: true, default: "" },
  tagline: { type: String, trim: true, default: "" },
  phone: { type: String, trim: true, default: "" },
  hours: { type: String, trim: true, default: "" },    // free text, e.g. "Daily · 10 AM – 10 PM"
  mapLink: { type: String, trim: true, default: "" },  // Google Maps share link (Directions button)
  mapQuery: { type: String, trim: true, default: "" }, // what the embedded map searches for
  photo: { type: String, default: "" },                // /uploads/branches/x.jpg
  isActive: { type: Boolean, default: true },
  sortOrder: { type: Number, default: 0 },
}, { timestamps: true });

storeLocationSchema.index({ isActive: 1, sortOrder: 1 });

module.exports = mongoose.model("StoreLocation", storeLocationSchema);

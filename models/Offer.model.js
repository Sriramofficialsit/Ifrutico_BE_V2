const mongoose = require("mongoose");

// A bookable "unlimited" offer (e.g. Unlimited Ice Cream Night) sold online through Razorpay.
// Customers pick one of the offer's branches, a visit date in [startDate, endDate] and the number of people.
// Dates are IST calendar days stored as "YYYY-MM-DD" so they never shift with server timezones.
const offerSchema = new mongoose.Schema({
  title: { type: String, required: true, trim: true },
  tagline: { type: String, trim: true, default: "" },        // one line under the title
  description: { type: String, trim: true, default: "" },
  highlights: [{ type: String, trim: true }],                // short bullet points ("All 24 flavours", …)
  terms: { type: String, trim: true, default: "" },
  image: { type: String, required: true },                   // /uploads/offers/x.jpg — landscape banner (also the hero slide)
  mobileImage: { type: String, default: "" },
  pricePerPerson: { type: Number, required: true, min: 1 },  // ₹, tax inclusive
  originalPrice: { type: Number, default: 0 },               // ₹, shown struck through when higher than the price
  branches: [{ type: mongoose.Schema.Types.ObjectId, ref: "StoreLocation" }],
  startDate: { type: String, required: true },               // first bookable visit day
  endDate: { type: String, required: true },                 // last bookable visit day
  maxPeoplePerBooking: { type: Number, default: 20, min: 1 },
  capacityPerDay: { type: Number, default: 0, min: 0 },      // people per branch per day, 0 = no limit
  isActive: { type: Boolean, default: true },                // bookings open
  showInHero: { type: Boolean, default: true },              // shown as a slide in the website hero
  sortOrder: { type: Number, default: 0 },
}, { timestamps: true });

offerSchema.index({ isActive: 1, endDate: 1 });

module.exports = mongoose.model("Offer", offerSchema);

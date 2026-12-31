const mongoose = require("mongoose");

// One paid (or attempted) reservation of an Offer. Created as "pending" when the Razorpay order is made,
// marked "paid" once the payment signature (or webhook) is verified, then redeemed once at the branch.
// Offer and branch details are copied in so the ticket stays correct if the offer/branch is edited later.
const offerBookingSchema = new mongoose.Schema({
  code: { type: String, required: true, unique: true },      // FR-XXXX-XXXX, shown on the ticket, typed by staff
  token: { type: String, required: true, unique: true },     // random, in the QR / ticket link
  offer: { type: mongoose.Schema.Types.ObjectId, ref: "Offer", required: true },
  offerTitle: { type: String, required: true },
  pricePerPerson: { type: Number, required: true },
  branch: { type: mongoose.Schema.Types.ObjectId, ref: "StoreLocation", required: true },
  branchInfo: {
    name: String, area: String, city: String, address: String, phone: String, hours: String, mapLink: String,
  },
  visitDate: { type: String, required: true },               // YYYY-MM-DD (IST)
  people: { type: Number, required: true, min: 1 },
  amount: { type: Number, required: true },                  // ₹ total charged
  customer: {
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, trim: true, lowercase: true },
    mobile: { type: String, required: true, trim: true },
  },
  status: { type: String, enum: ["pending", "paid", "failed"], default: "pending" },
  razorpay: {
    orderId: { type: String, index: true },
    paymentId: String,
    method: String,
  },
  paidAt: Date,
  emailSentAt: Date,
  emailError: String,
  redeemedAt: Date,
  redeemedBy: { type: mongoose.Schema.Types.ObjectId, ref: "Salesperson" },
  redeemedByName: String,
  redeemNote: { type: String, trim: true, default: "" },
}, { timestamps: true });

offerBookingSchema.index({ status: 1, createdAt: -1 });
offerBookingSchema.index({ offer: 1, branch: 1, visitDate: 1, status: 1 });
offerBookingSchema.index({ "customer.mobile": 1 });

module.exports = mongoose.model("OfferBooking", offerBookingSchema);

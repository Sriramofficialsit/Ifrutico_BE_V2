const mongoose = require("mongoose");

// Full-width slide in the landing page hero carousel (managed from Website → Hero Slides)
const heroSlideSchema = new mongoose.Schema({
  image: { type: String, required: true },          // /uploads/hero/x.jpg — landscape, shown on tablet/desktop
  mobileImage: { type: String, default: "" },       // optional portrait crop for phones
  eyebrow: { type: String, trim: true, default: "" },  // small label above the title
  title: { type: String, trim: true, default: "" },
  subtitle: { type: String, trim: true, default: "" },
  ctaLabel: { type: String, trim: true, default: "" },
  ctaLink: { type: String, trim: true, default: "" }, // "#favorites" or https://…
  align: { type: String, enum: ["left", "center"], default: "left" },
  isActive: { type: Boolean, default: true },
  sortOrder: { type: Number, default: 0 },
}, { timestamps: true });

heroSlideSchema.index({ isActive: 1, sortOrder: 1 });

module.exports = mongoose.model("HeroSlide", heroSlideSchema);

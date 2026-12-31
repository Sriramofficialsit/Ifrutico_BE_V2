const express = require("express");
const router = express.Router();
const Joi = require("joi");
const fs = require("fs");
const path = require("path");
const HeroSlide = require("../models/HeroSlide.model");
const Offer = require("../models/Offer.model");
const { verifyToken } = require("../middleware/auth.middleware");
const { authorizeRoles } = require("../middleware/role.middleware");
const { validateObjectId } = require("../middleware/publicSubmit.middleware");
const { heroUpload } = require("../middleware/upload.middleware");

const uploadsDir = path.resolve(__dirname, "..", "uploads", "hero");
const PUBLIC_FIELDS = "image mobileImage eyebrow title subtitle ctaLabel ctaLink align sortOrder";
const MAX_SLIDES = 12;

const str = (max) => Joi.string().trim().max(max).allow("");
// Button links: an on-page anchor (#favorites), a site path (/pure-joy) or an https URL — never javascript: etc.
const LINK = /^(#[\w-]{1,80}|\/[^\s]{0,300}|https:\/\/[^\s]{1,490})$/;
const slideSchema = Joi.object({
  eyebrow: str(60),
  title: str(120),
  subtitle: str(260),
  ctaLabel: str(40),
  ctaLink: Joi.string().trim().max(500).pattern(LINK).allow("")
    .messages({ "string.pattern.base": "Button link must be #section, /page or an https:// URL" }),
  align: Joi.string().valid("left", "center").default("left"),
  isActive: Joi.boolean().default(true),
  sortOrder: Joi.number().integer().min(0).max(10000),
  removeMobileImage: Joi.boolean(),
});

const fileUrl = (file) => (file ? `/uploads/hero/${file.filename}` : undefined);
const uploaded = (req, field) => fileUrl(req.files?.[field]?.[0]);

const removeFile = (url) => {
  if (!url) return;
  const full = path.resolve(__dirname, "..", `.${url}`);
  if (full.startsWith(uploadsDir + path.sep)) fs.unlink(full, () => {});
};
const discardUploads = (req) => { removeFile(uploaded(req, "image")); removeFile(uploaded(req, "mobileImage")); };

// Multer errors (wrong type / too large) become a readable 400 instead of a 500
const withImages = (req, res, next) =>
  heroUpload.fields([{ name: "image", maxCount: 1 }, { name: "mobileImage", maxCount: 1 }])(req, res, (err) => {
    if (err) {
      discardUploads(req);
      return res.status(400).json({ success: false, message: err.code === "LIMIT_FILE_SIZE" ? "Image must be under 6 MB" : err.message });
    }
    next();
  });

// GET /hero-slides/public — active slides for the landing page hero.
// `configured` is false until the admin has uploaded any slide, so the site keeps its built-in slides.
router.get("/public", async (req, res) => {
  try {
    const { openFilter, publicOffer } = require("./Offer.controller");
    const [data, total, offerDocs] = await Promise.all([
      HeroSlide.find({ isActive: true }).select(PUBLIC_FIELDS).sort({ sortOrder: 1, createdAt: 1 }).lean(),
      HeroSlide.estimatedDocumentCount(),
      Offer.find({ ...openFilter(), showInHero: true })
        .select("title tagline image mobileImage pricePerPerson originalPrice branches startDate endDate")
        .populate("branches", "name isActive").sort({ sortOrder: 1, createdAt: -1 }).limit(4).lean(),
    ]);
    // Bookable offers switched "on" for the hero become extra slides with a Book now button
    const offers = offerDocs.map(publicOffer).filter((o) => o.branches.length)
      .map(({ _id, title, tagline, image, mobileImage, pricePerPerson, originalPrice, startDate, endDate, branches }) =>
        ({ _id, title, tagline, image, mobileImage, pricePerPerson, originalPrice, startDate, endDate, branchCount: branches.length }));
    res.set("Cache-Control", "public, max-age=60");
    return res.json({ success: true, configured: total > 0, data, offers });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Server error." });
  }
});

router.use(verifyToken, authorizeRoles("admin"));

// GET /hero-slides — all slides (admin)
router.get("/", async (req, res) => {
  try {
    const data = await HeroSlide.find().sort({ sortOrder: 1, createdAt: 1 }).lean();
    return res.json({ success: true, data });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Server error." });
  }
});

// PATCH /hero-slides/reorder — { ids: [...] } in display order
router.patch("/reorder", async (req, res) => {
  const { error, value } = Joi.object({
    ids: Joi.array().items(Joi.string().hex().length(24)).max(100).required(),
  }).validate(req.body);
  if (error) return res.status(400).json({ success: false, message: error.details[0].message });
  try {
    await HeroSlide.bulkWrite(value.ids.map((id, i) => ({
      updateOne: { filter: { _id: id }, update: { $set: { sortOrder: i } } },
    })));
    return res.json({ success: true, message: "Order saved." });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Server error." });
  }
});

// POST /hero-slides — create (multipart: fields + required "image", optional "mobileImage")
router.post("/", withImages, async (req, res) => {
  const image = uploaded(req, "image");
  if (!image) {
    discardUploads(req);
    return res.status(400).json({ success: false, message: "Please upload a slide image." });
  }
  const { error, value } = slideSchema.validate(req.body, { stripUnknown: true });
  if (error) {
    discardUploads(req);
    return res.status(400).json({ success: false, message: error.details[0].message });
  }
  try {
    if (await HeroSlide.countDocuments() >= MAX_SLIDES) {
      discardUploads(req);
      return res.status(409).json({ success: false, message: `You can have up to ${MAX_SLIDES} slides. Delete one first.` });
    }
    delete value.removeMobileImage;
    if (value.sortOrder === undefined) {
      const last = await HeroSlide.findOne().sort({ sortOrder: -1 }).select("sortOrder").lean();
      value.sortOrder = last ? last.sortOrder + 1 : 0;
    }
    const doc = await HeroSlide.create({ ...value, image, mobileImage: uploaded(req, "mobileImage") || "" });
    return res.status(201).json({ success: true, data: doc, message: "Slide added." });
  } catch (err) {
    discardUploads(req);
    return res.status(500).json({ success: false, message: "Server error." });
  }
});

// PUT /hero-slides/:id — update (multipart; new files replace old ones, removeMobileImage=true clears the phone image)
router.put("/:id", validateObjectId, withImages, async (req, res) => {
  const { error, value } = slideSchema.validate(req.body, { stripUnknown: true });
  if (error) {
    discardUploads(req);
    return res.status(400).json({ success: false, message: error.details[0].message });
  }
  try {
    const doc = await HeroSlide.findById(req.params.id);
    if (!doc) {
      discardUploads(req);
      return res.status(404).json({ success: false, message: "Slide not found." });
    }
    const { removeMobileImage, ...fields } = value;
    const old = { image: doc.image, mobileImage: doc.mobileImage };
    Object.assign(doc, fields);
    const image = uploaded(req, "image");
    const mobileImage = uploaded(req, "mobileImage");
    if (image) doc.image = image;
    if (mobileImage) doc.mobileImage = mobileImage;
    else if (removeMobileImage) doc.mobileImage = "";
    await doc.save();
    if (old.image !== doc.image) removeFile(old.image);
    if (old.mobileImage && old.mobileImage !== doc.mobileImage) removeFile(old.mobileImage);
    return res.json({ success: true, data: doc, message: "Slide updated." });
  } catch (err) {
    discardUploads(req);
    return res.status(500).json({ success: false, message: "Server error." });
  }
});

// PATCH /hero-slides/:id/active — { isActive } show/hide on the website
router.patch("/:id/active", validateObjectId, async (req, res) => {
  const { error, value } = Joi.object({ isActive: Joi.boolean().required() }).validate(req.body);
  if (error) return res.status(400).json({ success: false, message: error.details[0].message });
  try {
    const doc = await HeroSlide.findByIdAndUpdate(req.params.id, { isActive: value.isActive }, { new: true });
    if (!doc) return res.status(404).json({ success: false, message: "Slide not found." });
    return res.json({ success: true, data: doc, message: value.isActive ? "Shown on website" : "Hidden from website" });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Server error." });
  }
});

// DELETE /hero-slides/:id
router.delete("/:id", validateObjectId, async (req, res) => {
  try {
    const doc = await HeroSlide.findByIdAndDelete(req.params.id);
    if (!doc) return res.status(404).json({ success: false, message: "Slide not found." });
    removeFile(doc.image);
    removeFile(doc.mobileImage);
    return res.json({ success: true, message: "Slide deleted." });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Server error." });
  }
});

module.exports = router;

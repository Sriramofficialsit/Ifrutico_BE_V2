const express = require("express");
const router = express.Router();
const Joi = require("joi");
const fs = require("fs");
const path = require("path");
const StoreLocation = require("../models/StoreLocation.model");
const { verifyToken } = require("../middleware/auth.middleware");
const { authorizeRoles } = require("../middleware/role.middleware");
const { validateObjectId } = require("../middleware/publicSubmit.middleware");
const { branchUpload } = require("../middleware/upload.middleware");

const uploadsDir = path.resolve(__dirname, "..", "uploads", "branches");
const PUBLIC_FIELDS = "name kind area city address tagline phone hours mapLink mapQuery photo sortOrder";

// The branches the landing page showed before they became editable; offered as a one-click import
const DEFAULT_LOCATIONS = [
  { name: "Annanagar Ulavar Sandhai", kind: "sourcing", area: "Anna Nagar", city: "Trichy", tagline: "Sourced from regulated local markets", mapLink: "https://maps.app.goo.gl/DGArAJELjnvbCRKY8", mapQuery: "Annanagar Ulavar Sandhai, Trichy, Tamil Nadu" },
  { name: "Palakarai Market", kind: "sourcing", area: "Committee Regulated Market", city: "Trichy", tagline: "Sourced from regulated local markets", mapLink: "https://maps.app.goo.gl/r4kXZ94JGiNaJdLo6", mapQuery: "Palakarai Market, Trichy, Tamil Nadu" },
  { name: "Kulithalai Ulavar Sandhai", kind: "sourcing", area: "Kulithalai", city: "Karur", tagline: "Direct farm sourcing with natural quality", mapLink: "https://maps.app.goo.gl/1swoGdmhDYcSdE8T9", mapQuery: "Kulithalai Ulavar Sandhai, Karur, Tamil Nadu" },
  { name: "Avalanche – Ooty", kind: "sourcing", area: "The Nilgiris", city: "Ooty", tagline: "Premium produce from high-altitude hills", mapLink: "https://maps.app.goo.gl/j7ojXbf8vjiynwFu6", mapQuery: "Avalanche, Ooty, Nilgiris, Tamil Nadu" },
];

const str = (max) => Joi.string().trim().max(max).allow("");
const locationSchema = Joi.object({
  name: Joi.string().trim().max(100).required(),
  kind: Joi.string().valid("outlet", "sourcing").default("outlet"),
  area: str(100),
  city: str(60),
  address: str(300),
  tagline: str(160),
  phone: str(30),
  hours: str(100),
  mapLink: Joi.string().trim().max(500).uri({ scheme: ["https"] }).allow(""),
  mapQuery: str(200),
  isActive: Joi.boolean().default(true),
  sortOrder: Joi.number().integer().min(0).max(10000),
  removePhoto: Joi.boolean(),
});

const removePhotoFile = (url) => {
  if (!url) return;
  const full = path.resolve(__dirname, "..", `.${url}`);
  if (full.startsWith(uploadsDir + path.sep)) fs.unlink(full, () => {});
};

// Multer errors (wrong type / too large) become a readable 400 instead of a 500
const withPhoto = (req, res, next) =>
  branchUpload.single("photo")(req, res, (err) => {
    if (err) return res.status(400).json({ success: false, message: err.code === "LIMIT_FILE_SIZE" ? "Photo must be under 4 MB" : err.message });
    next();
  });

const photoUrl = (file) => (file ? `/uploads/branches/${file.filename}` : undefined);

// GET /locations/public — active branches for the landing page.
// `configured` is false until the admin has created any branch, so the site can keep its built-in list.
router.get("/public", async (req, res) => {
  try {
    const [data, total] = await Promise.all([
      StoreLocation.find({ isActive: true }).select(PUBLIC_FIELDS).sort({ sortOrder: 1, createdAt: 1 }).lean(),
      StoreLocation.estimatedDocumentCount(),
    ]);
    res.set("Cache-Control", "public, max-age=120");
    return res.json({ success: true, configured: total > 0, data });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Server error." });
  }
});

router.use(verifyToken, authorizeRoles("admin"));

// GET /locations — all branches (admin)
router.get("/", async (req, res) => {
  try {
    const data = await StoreLocation.find().sort({ sortOrder: 1, createdAt: 1 }).lean();
    return res.json({ success: true, data });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Server error." });
  }
});

// POST /locations/import-defaults — copy the previous built-in list in (only when there are none)
router.post("/import-defaults", async (req, res) => {
  try {
    if (await StoreLocation.countDocuments()) {
      return res.status(409).json({ success: false, message: "Branches already exist." });
    }
    await StoreLocation.insertMany(DEFAULT_LOCATIONS.map((l, i) => ({ ...l, sortOrder: i })));
    return res.json({ success: true, message: "Imported the website's existing branches." });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Server error." });
  }
});

// PATCH /locations/reorder — { ids: [...] } in display order
router.patch("/reorder", async (req, res) => {
  const { error, value } = Joi.object({
    ids: Joi.array().items(Joi.string().hex().length(24)).max(500).required(),
  }).validate(req.body);
  if (error) return res.status(400).json({ success: false, message: error.details[0].message });
  try {
    await StoreLocation.bulkWrite(value.ids.map((id, i) => ({
      updateOne: { filter: { _id: id }, update: { $set: { sortOrder: i } } },
    })));
    return res.json({ success: true, message: "Order saved." });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Server error." });
  }
});

// POST /locations — create (multipart: fields + optional "photo")
router.post("/", withPhoto, async (req, res) => {
  const { error, value } = locationSchema.validate(req.body, { stripUnknown: true });
  if (error) {
    removePhotoFile(photoUrl(req.file));
    return res.status(400).json({ success: false, message: error.details[0].message });
  }
  try {
    delete value.removePhoto;
    if (value.sortOrder === undefined) {
      const last = await StoreLocation.findOne().sort({ sortOrder: -1 }).select("sortOrder").lean();
      value.sortOrder = last ? last.sortOrder + 1 : 0;
    }
    const doc = await StoreLocation.create({ ...value, photo: photoUrl(req.file) || "" });
    return res.status(201).json({ success: true, data: doc, message: "Branch added." });
  } catch (err) {
    removePhotoFile(photoUrl(req.file));
    return res.status(500).json({ success: false, message: "Server error." });
  }
});

// PUT /locations/:id — update (multipart; a new "photo" replaces the old one, removePhoto=true clears it)
router.put("/:id", validateObjectId, withPhoto, async (req, res) => {
  const { error, value } = locationSchema.validate(req.body, { stripUnknown: true });
  if (error) {
    removePhotoFile(photoUrl(req.file));
    return res.status(400).json({ success: false, message: error.details[0].message });
  }
  try {
    const doc = await StoreLocation.findById(req.params.id);
    if (!doc) {
      removePhotoFile(photoUrl(req.file));
      return res.status(404).json({ success: false, message: "Branch not found." });
    }
    const { removePhoto, ...fields } = value;
    const oldPhoto = doc.photo;
    Object.assign(doc, fields);
    if (req.file) doc.photo = photoUrl(req.file);
    else if (removePhoto) doc.photo = "";
    await doc.save();
    if (oldPhoto && oldPhoto !== doc.photo) removePhotoFile(oldPhoto);
    return res.json({ success: true, data: doc, message: "Branch updated." });
  } catch (err) {
    removePhotoFile(photoUrl(req.file));
    return res.status(500).json({ success: false, message: "Server error." });
  }
});

// PATCH /locations/:id/active — { isActive } show/hide on the website
router.patch("/:id/active", validateObjectId, async (req, res) => {
  const { error, value } = Joi.object({ isActive: Joi.boolean().required() }).validate(req.body);
  if (error) return res.status(400).json({ success: false, message: error.details[0].message });
  try {
    const doc = await StoreLocation.findByIdAndUpdate(req.params.id, { isActive: value.isActive }, { new: true });
    if (!doc) return res.status(404).json({ success: false, message: "Branch not found." });
    return res.json({ success: true, data: doc, message: value.isActive ? "Shown on website" : "Hidden from website" });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Server error." });
  }
});

// DELETE /locations/:id
router.delete("/:id", validateObjectId, async (req, res) => {
  try {
    const doc = await StoreLocation.findByIdAndDelete(req.params.id);
    if (!doc) return res.status(404).json({ success: false, message: "Branch not found." });
    removePhotoFile(doc.photo);
    return res.json({ success: true, message: "Branch deleted." });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Server error." });
  }
});

module.exports = router;

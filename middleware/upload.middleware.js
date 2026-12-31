const multer = require("multer");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

// Extension is derived from the validated mimetype, never from the client filename
const EXT_BY_MIME = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp" };

const makeUploader = ({ dir, prefix = () => "", maxSize, mimes }) => {
  fs.mkdirSync(dir, { recursive: true });
  return multer({
    storage: multer.diskStorage({
      destination: (req, file, cb) => cb(null, dir),
      filename: (req, file, cb) =>
        cb(null, `${prefix(req)}${Date.now()}-${crypto.randomBytes(6).toString("hex")}${EXT_BY_MIME[file.mimetype]}`),
    }),
    fileFilter: (req, file, cb) =>
      mimes.includes(file.mimetype) ? cb(null, true) : cb(new Error("Only JPG, PNG or WebP images are allowed")),
    limits: { fileSize: maxSize, files: 5 },
  });
};

const productUpload = makeUploader({
  dir: path.join(__dirname, "..", "uploads", "products"),
  maxSize: 8 * 1024 * 1024,
  mimes: ["image/jpeg", "image/png"],
});

// Campaign posters / event banners (emailed, so kept small)
const campaignUpload = makeUploader({
  dir: path.join(__dirname, "..", "uploads", "campaigns"),
  maxSize: 3 * 1024 * 1024,
  mimes: ["image/jpeg", "image/png"],
});

// Landing-page branch photos
const branchUpload = makeUploader({
  dir: path.join(__dirname, "..", "uploads", "branches"),
  maxSize: 4 * 1024 * 1024,
  mimes: ["image/jpeg", "image/png", "image/webp"],
});

// Landing-page hero slides (full-width banners, so allowed a little larger)
const heroUpload = makeUploader({
  dir: path.join(__dirname, "..", "uploads", "hero"),
  maxSize: 6 * 1024 * 1024,
  mimes: ["image/jpeg", "image/png", "image/webp"],
});

// Bookable offer banners (also used as the hero slide for the offer)
const offerUpload = makeUploader({
  dir: path.join(__dirname, "..", "uploads", "offers"),
  maxSize: 6 * 1024 * 1024,
  mimes: ["image/jpeg", "image/png", "image/webp"],
});

module.exports = productUpload;
module.exports.offerUpload = offerUpload;
module.exports.heroUpload = heroUpload;
module.exports.branchUpload = branchUpload;
module.exports.campaignUpload = campaignUpload;

const product = require("express").Router();
const path = require("path");
const fs = require("fs");
const mongoose = require("mongoose");
const Product = require("../models/Products.model");
const BranchStock = require("../models/BranchStock.model");
const SalesPerson = require("../models/Salesperson.model");
const { verifyToken } = require("../middleware/auth.middleware");
const { authorizeRoles } = require("../middleware/role.middleware");
const Joi = require("joi");
const upload = require("../middleware/upload.middleware");

const uploadsDir = path.resolve(__dirname, "..", "uploads", "products");

// Best-effort removal of files on disk (paths are either multer files or stored "/uploads/products/x" URLs)
const removeImages = (imgPaths = []) => {
  imgPaths.forEach((imgPath) => {
    const fullPath = path.resolve(__dirname, "..", String(imgPath).replace(/^\//, ""));
    if (fullPath.startsWith(uploadsDir + path.sep)) fs.unlink(fullPath, () => {});
  });
};
const removeUploaded = (files = []) => removeImages(files.map((f) => `/uploads/products/${f.filename}`));

const withStatus = (p) => ({
  ...p,
  unit: p.unit || "pcs", // documents created before units existed
  priceQty: p.priceQty || 1, // documents created before price-per-quantity existed
  status: p.stock === 0 ? "out_of_stock" : p.stock / (p.priceQty || 1) <= 5 ? "low_stock" : "in_stock", // 5 packs or fewer
});

// The browser-declared mimetype is attacker-controlled, so also check the file's real signature (magic bytes)
const looksLikeImage = (filePath) => {
  try {
    const fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(8);
    fs.readSync(fd, buf, 0, 8, 0);
    fs.closeSync(fd);
    const jpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    const png = buf.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    return jpeg || png;
  } catch {
    return false;
  }
};

// Turns multer errors (type/size) into 400s instead of an unhandled 500
const handleUpload = (req, res, next) => {
  upload.array("images", 5)(req, res, (err) => {
    if (err) return res.status(400).json({ success: false, message: err.message });
    const bad = (req.files || []).find((f) => !looksLikeImage(f.path));
    if (bad) {
      removeUploaded(req.files);
      return res.status(400).json({ success: false, message: "Uploaded file is not a valid JPG or PNG image" });
    }
    next();
  });
};

const { UNITS } = require("../utils/billUnits");
const { DUST, hasStock, takeStock, addStock, takenFrom } = require("../utils/stockOps");
const PIPE = { updatePipeline: true };

// Countable items can't be fractional; weights/volumes can (up to 3 decimals, e.g. 0.250 kg)
const stockError = (unit, stock) =>
  unit === "pcs" && !Number.isInteger(stock) ? "Stock must be a whole number for items counted in pcs." : null;

const PRESET_CATEGORIES = ["fruits", "vegetables", "flowers", "nuts", "spices", "herbals"];
// Presets or a custom category; stored lowercase so "Juices" and "juices" are the same category
const categoryField = Joi.string().trim().lowercase().min(1).max(50);

// Optional measurement links (0 / blank = not set) so one product can be sold in pcs, weight and volume
const pieceGramsField = Joi.number().min(0).max(100000).precision(3).empty(""); // weight of 1 pc in g
const gramsPerLitreField = Joi.number().min(0).max(5000).precision(1).empty(""); // this product's density; 0 = global
const packWeightField = Joi.number().min(0).max(10000000).precision(3).empty("");  // g per box
const packVolumeField = Joi.number().min(0).max(10000000).precision(3).empty("");  // ml per box
const packCountField = Joi.number().min(0).max(1000000).precision(3).empty("");    // pcs / scoops per box
const packCountUnitField = Joi.string().valid("pcs", "scoop");
const conversionFields = {
  pieceGrams: pieceGramsField.default(0), gramsPerLitre: gramsPerLitreField.default(0),
  packWeight: packWeightField.default(0), packVolume: packVolumeField.default(0),
  packCount: packCountField.default(0), packCountUnit: packCountUnitField.default("pcs"),
};

// Price and stock are per box: when the box contents give the stock unit's amount, priceQty must match it
// (e.g. unit kg + box 4000 g -> priceQty 4), so "₹ per box" and every conversion agree.
const packProblem = (v) => {
  const { unit, packWeight: W = 0, packVolume: V = 0, packCount: N = 0, packCountUnit = "pcs" } = v;
  if ((unit === "pcs" || unit === "scoop") && N > 0 && packCountUnit !== unit) return `Stock is counted in ${unit} but the box count is in ${packCountUnit}.`;
  if (unit === "pcs" && N > 0 && !Number.isInteger(N)) return "Pieces per box must be a whole number.";
  return null;
};
const packQtyFor = (v) => {
  const { unit, packWeight: W = 0, packVolume: V = 0, packCount: N = 0 } = v;
  const r = (n) => Math.round(n * 1000) / 1000;
  if (unit === "g" && W > 0) return r(W);
  if (unit === "kg" && W > 0) return r(W / 1000);
  if (unit === "ml" && V > 0) return r(V);
  if (unit === "ltr" && V > 0) return r(V / 1000);
  if ((unit === "pcs" || unit === "scoop") && N > 0) return r(N);
  return null;
};

const productSchema = Joi.object({
  sku: Joi.string().trim().max(30).required(),
  itemName: Joi.string().trim().max(100).required(),
  category: categoryField.required(),
  price: Joi.number().min(0).required(),
  priceQty: Joi.number().min(0.001).precision(3).default(1),
  unit: Joi.string().valid(...UNITS).default("pcs"),
  gstIncluded: Joi.boolean().default(false), // multipart sends "true"/"false"; Joi converts
  stock: Joi.number().min(0).precision(3).required(),
  ...conversionFields,
});

const fetchSchema = Joi.object({
  page: Joi.number().min(1).default(1),
  limit: Joi.number().min(1).max(1000).default(10),
  category: categoryField,
  search: Joi.string().allow(""),
  // admin only: "central" (default) or a branch id. Staff are always pinned to their own branch.
  branch: Joi.string().allow("")
});

const transferSchema = Joi.object({
  sku: Joi.string().trim().max(30).required(),
  branchId: Joi.string().length(24).required(),
  // Up to 6 decimals: "move all" sends the exact stock left after converted sales (e.g. 9.047619 L)
  quantity: Joi.number().min(0.000001).precision(6).required(),
  // to_branch: central -> branch, to_central: branch -> central (return)
  direction: Joi.string().valid("to_branch", "to_central").default("to_branch"),
});

const updateProductSchema = Joi.object({
  itemName: Joi.string().trim().max(100),
  category: categoryField,
  price: Joi.number().min(0),
  priceQty: Joi.number().min(0.001).precision(3),
  unit: Joi.string().valid(...UNITS),
  gstIncluded: Joi.boolean(),
  stock: Joi.number().min(0).precision(3),
  // Central stock the edit form was opened with (exact, no rounding). When given with `stock`, the save only
  // applies if stock is still that value, so a sale made while the form was open is never overwritten.
  stockWas: Joi.number().min(0),
  pieceGrams: pieceGramsField,
  gramsPerLitre: gramsPerLitreField,
  packWeight: packWeightField,
  packVolume: packVolumeField,
  packCount: packCountField,
  packCountUnit: packCountUnitField,
}).min(1); 



product.post("/add", verifyToken, authorizeRoles("admin"), handleUpload, async (req, res) => {
    try {
      const { error, value } = productSchema.validate(req.body, {
        abortEarly: false
      });

      if (error) {
        removeUploaded(req.files);
        return res.status(400).json({
          success: false,
          message: error.details.map(err => err.message)
        });
      }

      let { sku, itemName, category, price, priceQty, unit, stock, gstIncluded, pieceGrams, gramsPerLitre, packWeight, packVolume, packCount, packCountUnit } = value;
      const packErr = packProblem(value);
      if (packErr) { removeUploaded(req.files); return res.status(400).json({ success: false, message: [packErr] }); }
      priceQty = packQtyFor(value) ?? priceQty;

      const unitStockError = stockError(unit, stock);
      if (unitStockError) {
        removeUploaded(req.files);
        return res.status(400).json({ success: false, message: [unitStockError] });
      }

      
      const imageUrls = req.files?.map(
        (file) => `/uploads/products/${file.filename}`
      ) || [];

      
      const existing = await Product.findOne({ sku });
      if (existing) {
        removeUploaded(req.files);
        return res.status(400).json({
          success: false,
          message: "SKU already exists"
        });
      }
      const newProduct = await Product.create({
        sku,
        itemName,
        category,
        price,
        priceQty,
        unit,
        gstIncluded,
        stock,
        pieceGrams,
        gramsPerLitre,
        packWeight,
        packVolume,
        packCount,
        packCountUnit,
        images: imageUrls
      });

      return res.status(201).json({
        success: true,
        data: newProduct
      });

    } catch (error) {
      removeUploaded(req.files);
      if (error.code === 11000) {
        return res.status(400).json({
          success: false,
          message: "SKU already exists"
        });
      }

      return res.status(500).json({
        success: false,
        message: "Internal Server Error"
      });
    }
  }
);
// GET /product/public — flavours currently in stock, for the landing page "Available Now" section.
// Public, so it exposes no prices, SKUs or quantities: only name, category, one image and an
// availability level. Stock counts the warehouse plus every branch; products sharing a name
// (e.g. the same flavour in two pack sizes) are merged into one entry.
product.get("/public", async (req, res) => {
  try {
    const rows = await Product.aggregate([
      { $lookup: { from: BranchStock.collection.name, localField: "_id", foreignField: "product", as: "bs" } },
      { $set: { total: { $add: [{ $ifNull: ["$stock", 0] }, { $sum: "$bs.stock" }] } } },
      { $match: { total: { $gt: DUST } } },
      { $set: { packs: { $divide: ["$total", { $cond: [{ $gt: ["$priceQty", 0] }, "$priceQty", 1] }] } } },
      { $sort: { updatedAt: -1 } },
      {
        $group: {
          _id: { $toLower: { $trim: { input: "$itemName" } } },
          name: { $first: "$itemName" },
          category: { $first: "$category" },
          images: { $push: { $arrayElemAt: ["$images", 0] } },
          packs: { $sum: "$packs" },
          updatedAt: { $max: "$updatedAt" },
        },
      },
      { $sort: { _id: 1 } },
      { $limit: 200 },
    ]);
    const data = rows.map((r) => ({
      key: r._id,
      name: r.name.trim(),
      category: r.category || "",
      image: r.images.find(Boolean) || "",
      availability: r.packs <= 5 ? "limited" : "available", // same 5-pack threshold as the dashboard's "low stock"
    }));
    res.set("Cache-Control", "public, max-age=60");
    return res.json({ success: true, data, updatedAt: new Date().toISOString() });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Internal Server Error" });
  }
});

// Preset categories plus every custom one already used, for the product form's category picker
product.get("/categories", verifyToken, async (req, res) => {
  try {
    const used = await Product.distinct("category");
    const data = [...new Set([...PRESET_CATEGORIES, ...used.filter(Boolean)])];
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Internal Server Error" });
  }
});

product.get("/fetch", verifyToken, async (req, res) => {
  try {
    const { error, value } = fetchSchema.validate(req.query, { abortEarly: false });
    if (error) {
      return res.status(400).json({ success: false, message: error.details.map((err) => err.message) });
    }
    const { page, limit, category, search } = value;
    const skip = (page - 1) * limit;
    const isAdmin = req.user.role === "admin";

    // Which stock the `stock` field reports: staff -> own branch; admin -> chosen branch or central
    let branchId = null;
    if (!isAdmin) branchId = req.user.id;
    else if (value.branch && value.branch !== "central") {
      if (!mongoose.Types.ObjectId.isValid(value.branch)) {
        return res.status(400).json({ success: false, message: "Invalid branch ID" });
      }
      branchId = value.branch;
    }

    const query = {};
    if (category) query.category = category;
    if (search) query.$text = { $search: search };

    // Summary for the stock page's cards: whole catalogue (ignores search/category), in the stock being viewed.
    // "low" uses the same rule as withStatus: 5 packs or fewer.
    const summaryPipeline = [
      ...(branchId
        ? [
            { $lookup: { from: BranchStock.collection.name, let: { pid: "$_id" }, pipeline: [
              { $match: { $expr: { $and: [{ $eq: ["$product", "$$pid"] }, { $eq: ["$branch", new mongoose.Types.ObjectId(branchId)] }] } } },
            ], as: "bs" } },
            { $set: { s: { $ifNull: [{ $first: "$bs.stock" }, 0] } } },
          ]
        : [{ $set: { s: { $ifNull: ["$stock", 0] } } }]),
      { $set: { packs: { $divide: ["$s", { $cond: [{ $gt: ["$priceQty", 0] }, "$priceQty", 1] }] } } },
      { $group: {
        _id: null,
        total: { $sum: 1 },
        out: { $sum: { $cond: [{ $lte: ["$s", 0] }, 1, 0] } },
        low: { $sum: { $cond: [{ $and: [{ $gt: ["$s", 0] }, { $lte: ["$packs", 5] }] }, 1, 0] } },
      } },
    ];

    const [products, total, summaryRows] = await Promise.all([
      Product.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      Product.countDocuments(query),
      Product.aggregate(summaryPipeline),
    ]);
    const s = summaryRows[0] || { total: 0, out: 0, low: 0 };
    const summary = { total: s.total, outOfStock: s.out, lowStock: s.low, inStock: s.total - s.out - s.low };

    const ids = products.map((p) => p._id);
    const rows = await BranchStock.find({ product: { $in: ids }, ...(isAdmin ? {} : { branch: branchId }) })
      .populate("branch", "name")
      .lean();

    const data = products.map((p) => {
      const mine = rows.filter((r) => String(r.product) === String(p._id));
      const out = { ...p };
      if (isAdmin) out.centralStock = p.stock; // central (warehouse) stock is admin-only
      if (branchId) out.stock = mine.find((r) => String(r.branch?._id || r.branch) === String(branchId))?.stock || 0;
      if (isAdmin) {
        out.branchStocks = mine
          .filter((r) => r.branch)
          .map((r) => ({ branchId: r.branch._id, branchName: r.branch.name, stock: r.stock }));
      }
      return withStatus(out);
    });

    return res.status(200).json({
      success: true,
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
      summary,
      data,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Internal Server Error" });
  }
});

// Admin: add newly received stock to central stock. $inc keeps it atomic, so sales made at the
// same moment are never overwritten (unlike setting an absolute stock through /update).
const restockSchema = Joi.object({
  sku: Joi.string().trim().max(30).required(),
  quantity: Joi.number().min(0.001).precision(3), // in stock units (g / ml / pcs ...)
  boxes: Joi.number().integer().min(1).max(100000), // whole boxes; each adds one box (priceQty units)
  // Optional: average weight of one box received (g). Stock grows by boxes × this weight and the box size
  // becomes the average of all boxes held, so the box count and the total weight both stay exact.
  boxWeight: Joi.number().min(0).max(10000000).precision(3),
}).xor("quantity", "boxes");
const WEIGHT_PER_G = { g: 1, kg: 1000 };
product.post("/restock", verifyToken, authorizeRoles("admin"), async (req, res) => {
  try {
    const { error, value } = restockSchema.validate(req.body, { abortEarly: false });
    if (error) {
      return res.status(400).json({ success: false, message: error.details.map((e) => e.message) });
    }
    const sku = value.sku.toUpperCase();
    const prod = await Product.findOne({ sku }).select("unit priceQty packWeight").lean();
    if (!prod) return res.status(404).json({ success: false, message: "Product not found" });
    const unit = prod.unit || "pcs";
    const oldPer = Number(prod.priceQty) > 0 ? Number(prod.priceQty) : 1;

    const perG = WEIGHT_PER_G[unit];
    if (value.boxes != null && oldPer !== 1 && perG && value.boxWeight > 0) {
      // Boxed product with the real weight of the boxes received: the stock grows by exactly what arrived, and the
      // box size becomes the average box, so "boxes × box size" always equals the true total weight.
      // e.g. 10 × 1.95 kg (19.5 kg) + 10 boxes of 1.85 kg (18.5 kg) -> 38 kg = 20 × 1.9 kg.
      const added = value.boxes * (value.boxWeight / perG);            // stock units received
      const boxesBefore = { $divide: [{ $ifNull: ["$stock", 0] }, oldPer] };
      const updated = await Product.findOneAndUpdate(
        { _id: prod._id, priceQty: prod.priceQty },
        [
          { $set: { stock: { $round: [{ $add: [{ $ifNull: ["$stock", 0] }, added] }, 6] }, _boxes: { $add: [boxesBefore, value.boxes] } } },
          { $set: { priceQty: { $max: [0.001, { $round: [{ $divide: ["$stock", "$_boxes"] }, 3] }] } } },
          { $set: { packWeight: { $round: [{ $multiply: ["$priceQty", perG] }, 3] } } },
          { $unset: "_boxes" },
        ],
        { returnDocument: "after", updatePipeline: true }
      ).lean();
      if (!updated) return res.status(409).json({ success: false, message: "The product was changed meanwhile. Please try again." });
      return res.status(200).json({ success: true, message: "Stock added", data: withStatus(updated) });
    }

    if (value.boxes != null) value.quantity = value.boxes * oldPer;
    const unitStockErr = stockError(unit, value.quantity);
    if (unitStockErr) return res.status(400).json({ success: false, message: [unitStockErr] });

    const updated = await Product.findOneAndUpdate(
      { _id: prod._id },
      [{ $set: { stock: { $round: [{ $add: [{ $ifNull: ["$stock", 0] }, value.quantity] }, 6] } } }],
      { returnDocument: "after", updatePipeline: true }
    ).lean();
    return res.status(200).json({ success: true, message: "Stock added", data: withStatus(updated) });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Internal Server Error" });
  }
});

// Admin: move stock between central and a branch. Each step is an atomic guarded update.
product.post("/transfer", verifyToken, authorizeRoles("admin"), async (req, res) => {
  try {
    const { error, value } = transferSchema.validate(req.body, { abortEarly: false });
    if (error) {
      return res.status(400).json({ success: false, message: error.details.map((e) => e.message) });
    }
    const { branchId, quantity, direction } = value;
    const sku = value.sku.toUpperCase();

    const branch = await SalesPerson.findOne({ _id: branchId, role: "staff" }).select("name").lean();
    if (!branch) return res.status(404).json({ success: false, message: "Branch not found" });

    const prod = await Product.findOne({ sku }).select("unit itemName").lean();
    if (!prod) return res.status(404).json({ success: false, message: "Product not found" });
    const unitStockErr = stockError(prod.unit || "pcs", quantity);
    if (unitStockErr) return res.status(400).json({ success: false, message: [unitStockErr] });

    // Guarded, rounded moves (utils/stockOps): the whole remainder moves when only dust would be left behind
    if (direction === "to_branch") {
      const from = await Product.findOneAndUpdate({ _id: prod._id, ...hasStock(quantity) }, takeStock(quantity), PIPE);
      if (!from) return res.status(400).json({ success: false, message: "Not enough central stock" });
      const moved = takenFrom(from.stock, quantity);
      try {
        await BranchStock.findOneAndUpdate({ product: prod._id, branch: branchId }, addStock(moved), { upsert: true, ...PIPE });
      } catch (e) {
        await Product.updateOne({ _id: prod._id }, addStock(moved), PIPE);
        throw e;
      }
    } else {
      const from = await BranchStock.findOneAndUpdate({ product: prod._id, branch: branchId, ...hasStock(quantity) }, takeStock(quantity), PIPE);
      if (!from) return res.status(400).json({ success: false, message: `${branch.name} doesn't have that much stock` });
      await Product.updateOne({ _id: prod._id }, addStock(takenFrom(from.stock, quantity)), PIPE);
    }

    return res.status(200).json({ success: true, message: "Stock transferred" });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Internal Server Error" });
  }
});
// Admin: move many products at once between central and one branch. All-or-nothing:
// if any line fails, the lines already applied are reversed and nothing changes.
const bulkTransferSchema = Joi.object({
  branchId: Joi.string().length(24).required(),
  direction: Joi.string().valid("to_branch", "to_central").default("to_branch"),
  items: Joi.array()
    .items(Joi.object({ sku: Joi.string().trim().max(30).required(), quantity: Joi.number().min(0.000001).precision(6).required() }))
    .min(1).max(200).required(),
});

product.post("/transfer-bulk", verifyToken, authorizeRoles("admin"), async (req, res) => {
  const applied = []; // { productId, quantity } already moved, for rollback
  let direction = "to_branch";
  let branchId;
  const undo = async () => {
    for (const a of applied.reverse()) {
      try {
        if (direction === "to_branch") {
          await Product.updateOne({ _id: a.productId }, addStock(a.quantity), PIPE);
          await BranchStock.updateOne({ product: a.productId, branch: branchId }, takeStock(a.quantity), PIPE);
        } else {
          await BranchStock.updateOne({ product: a.productId, branch: branchId }, addStock(a.quantity), PIPE);
          await Product.updateOne({ _id: a.productId }, takeStock(a.quantity), PIPE);
        }
      } catch (e) {
        console.error("Bulk transfer rollback failed:", e);
      }
    }
  };

  try {
    const { error, value } = bulkTransferSchema.validate(req.body, { abortEarly: false });
    if (error) return res.status(400).json({ success: false, message: error.details.map((e) => e.message) });
    ({ branchId, direction } = value);

    const branch = await SalesPerson.findOne({ _id: branchId, role: "staff" }).select("name").lean();
    if (!branch) return res.status(404).json({ success: false, message: "Branch not found" });

    // Merge duplicate SKUs so one product can't be listed twice
    const wanted = new Map();
    value.items.forEach((i) => {
      const sku = i.sku.toUpperCase();
      wanted.set(sku, Math.round(((wanted.get(sku) || 0) + i.quantity) * 1e6) / 1e6);
    });

    const prods = await Product.find({ sku: { $in: [...wanted.keys()] } }).select("sku itemName unit").lean();
    const bySku = new Map(prods.map((p) => [p.sku, p]));
    const missing = [...wanted.keys()].filter((k) => !bySku.has(k));
    if (missing.length) return res.status(404).json({ success: false, message: `Product not found: ${missing.join(", ")}` });

    for (const [sku, quantity] of wanted) {
      const prod = bySku.get(sku);
      const unitErr = stockError(prod.unit || "pcs", quantity);
      if (unitErr) { await undo(); return res.status(400).json({ success: false, message: `${prod.itemName}: ${unitErr}` }); }

      let moved;
      if (direction === "to_branch") {
        const from = await Product.findOneAndUpdate({ _id: prod._id, ...hasStock(quantity) }, takeStock(quantity), PIPE);
        if (!from) { await undo(); return res.status(400).json({ success: false, message: `Not enough central stock for ${prod.itemName}` }); }
        moved = takenFrom(from.stock, quantity);
        try {
          await BranchStock.findOneAndUpdate({ product: prod._id, branch: branchId }, addStock(moved), { upsert: true, ...PIPE });
        } catch (e) {
          await Product.updateOne({ _id: prod._id }, addStock(moved), PIPE);
          throw e;
        }
      } else {
        const from = await BranchStock.findOneAndUpdate({ product: prod._id, branch: branchId, ...hasStock(quantity) }, takeStock(quantity), PIPE);
        if (!from) { await undo(); return res.status(400).json({ success: false, message: `${branch.name} doesn't have enough ${prod.itemName}` }); }
        moved = takenFrom(from.stock, quantity);
        await Product.updateOne({ _id: prod._id }, addStock(moved), PIPE);
      }
      applied.push({ productId: prod._id, quantity: moved });
    }

    return res.status(200).json({ success: true, message: `${applied.length} product${applied.length === 1 ? "" : "s"} transferred`, count: applied.length });
  } catch (error) {
    await undo();
    return res.status(500).json({ success: false, message: "Internal Server Error" });
  }
});

product.delete("/delete/:sku", verifyToken, authorizeRoles("admin"),async (req, res) => {
  try {
    const sku = req.params.sku.trim().toUpperCase();

    const deleted = await Product.findOneAndDelete({ sku });

    if (!deleted) {
      return res.status(404).json({
        success: false,
        message: "Product not found"
      });
    }
    removeImages(deleted.images);
    await BranchStock.deleteMany({ product: deleted._id });

    return res.status(200).json({
      success: true,
      message: "Product deleted"
    });

  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Internal Server Error"
    });
  }
});
product.put(
  "/update/:sku",
  verifyToken,
  authorizeRoles("admin"),
  handleUpload,
  async (req, res) => {
    try {
      const sku = req.params.sku.trim().toUpperCase();
      const { error, value } = updateProductSchema.validate(req.body, {
        abortEarly: false,
        stripUnknown: true,   // silently drop any extra keys (e.g. sku echoed back)
      });

      if (error) {
        removeUploaded(req.files);
        return res.status(400).json({
          success: false,
          message: error.details.map((err) => err.message),
        });
      }

      const productDoc = await Product.findOne({ sku });

      if (!productDoc) {
        removeUploaded(req.files);
        return res.status(404).json({
          success: false,
          message: "Product not found",
        });
      }

      // Build the $set payload from validated fields
      const { stockWas, ...setPayload } = value;
      const merged = { unit: productDoc.unit || "pcs", packWeight: productDoc.packWeight || 0, packVolume: productDoc.packVolume || 0, packCount: productDoc.packCount || 0, packCountUnit: productDoc.packCountUnit || "pcs", ...value };
      const packErr = packProblem(merged);
      if (packErr) { removeUploaded(req.files); return res.status(400).json({ success: false, message: [packErr] }); }
      const boxQty = packQtyFor(merged);
      if (boxQty !== null) setPayload.priceQty = boxQty;

      const unitStockError = stockError(value.unit ?? productDoc.unit ?? "pcs", value.stock ?? productDoc.stock);
      if (unitStockError) {
        removeUploaded(req.files);
        return res.status(400).json({ success: false, message: [unitStockError] });
      }

      if (req.files && req.files.length > 0) {
        setPayload.images = req.files.map(
          (file) => `/uploads/products/${file.filename}`
        );
      }

      // Use $set so only the supplied fields are updated — prevents
      // overwriting required subdocuments like `products` on a Bill document.
      const guard = setPayload.stock !== undefined && stockWas !== undefined ? { stock: stockWas } : {};
      const updatedProduct = await Product.findOneAndUpdate(
        { sku, ...guard },
        { $set: setPayload },
        { new: true, runValidators: true }
      );
      if (!updatedProduct) {
        if (req.files && req.files.length > 0) removeUploaded(req.files);
        return res.status(409).json({ success: false, message: "Stock changed (a sale or transfer happened) while you were editing. Close and open the product again." });
      }
      // Old images are removed only once the new ones are saved
      if (req.files && req.files.length > 0) removeImages(productDoc.images);

      return res.status(200).json({
        success: true,
        data: updatedProduct,
      });
    } catch (error) {
      removeUploaded(req.files);
      return res.status(500).json({
        success: false,
        message: "Internal Server Error",
      });
    }
  }
);

module.exports = product;

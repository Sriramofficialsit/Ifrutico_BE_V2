// Printed loyalty cards. Admins issue a card per customer (by mobile); its QR opens a public page
// showing that customer's purchases, invoice PDFs and the offers they can still use.
// The QR holds only a random token (no mobile number): re-issuing replaces it and the old card stops working.
const router = require("express").Router();
const crypto = require("crypto");
const mongoose = require("mongoose");
const { rateLimit, ipKeyGenerator } = require("express-rate-limit");

const Customer = require("../models/Customer.model");
const Bill = require("../models/Bill.model");
const Coupon = require("../models/Coupon.model");
const Settings = require("../models/settings.model");
const { verifyToken } = require("../middleware/auth.middleware");
const { authorizeRoles } = require("../middleware/role.middleware");
const { buildInvoicePdf, lineText } = require("../utils/invoiceService");
const { offerText } = require("../utils/coupon");

const admin = [verifyToken, authorizeRoles("admin")];
const VALID_BILL = { status: { $nin: ["cancelled", "refunded", "failed"] } };
const isMobile = (m) => /^[0-9]{10}$/.test(m);
const TOKEN_RX = /^[A-Za-z0-9_-]{32}$/;

const publicBase = () => (process.env.PUBLIC_URL || process.env.FRONTEND_URL || "https://ifrutico.com").replace(/\/+$/, "");
const cardUrl = (token) => `${publicBase()}/card/${token}`;
const newToken = () => crypto.randomBytes(24).toString("base64url"); // 32 chars
const newCardNumber = () => `${new Date().getFullYear()}${String(crypto.randomInt(0, 1e12)).padStart(12, "0")}`; // 16 digits

const totalsFor = async (mobile) => {
  const [t] = await Bill.aggregate([
    { $match: { ...VALID_BILL, mobileNumber: mobile } },
    { $group: { _id: null, orders: { $sum: 1 }, spent: { $sum: "$totalAmount" }, saved: { $sum: { $add: [{ $ifNull: ["$discountAmount", 0] }, { $ifNull: ["$itemDiscountAmount", 0] }] } }, first: { $min: "$createdAt" }, last: { $max: "$createdAt" } } },
  ]);
  return {
    orders: t?.orders || 0,
    spent: Number((t?.spent || 0).toFixed(2)),
    saved: Number((t?.saved || 0).toFixed(2)),
    firstOrderAt: t?.first || null,
    lastOrderAt: t?.last || null,
  };
};

const adminCard = (c, stats) => ({
  name: c.name,
  mobile: c.mobile,
  email: c.email || "",
  cardNumber: c.cardNumber || null,
  cardIssuedAt: c.cardIssuedAt || null,
  memberSince: stats?.firstOrderAt || c.createdAt,
  url: c.cardToken ? cardUrl(c.cardToken) : null,
  stats,
});

// Customer profile by mobile; created from their latest bill if they only exist on bills
const profileFor = async (mobile) => {
  let c = await Customer.findOne({ mobile });
  if (c) return c;
  const last = await Bill.findOne({ mobileNumber: mobile }).sort({ createdAt: -1 }).select("customerName customerEmail").lean();
  if (!last) return null;
  try {
    c = await Customer.create({ mobile, name: last.customerName, email: last.customerEmail || undefined });
  } catch (e) {
    if (e.code !== 11000) throw e;
    c = await Customer.findOne({ mobile });
  }
  return c;
};

// ── Admin ────────────────────────────────────────────────────

// GET /cards — issued cards, newest first
router.get("/", ...admin, async (req, res) => {
  try {
    const list = await Customer.find({ cardToken: { $exists: true } })
      .select("name mobile email cardNumber cardIssuedAt cardToken createdAt")
      .sort({ cardIssuedAt: -1 })
      .limit(200)
      .lean();
    return res.json({ success: true, data: list.map((c) => adminCard(c)) });
  } catch (e) {
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

// GET /cards/:mobile — the customer's card (if issued) and totals
router.get("/:mobile", ...admin, async (req, res) => {
  try {
    const { mobile } = req.params;
    if (!isMobile(mobile)) return res.status(400).json({ success: false, message: "Invalid mobile number" });
    const c = await profileFor(mobile);
    if (!c) return res.status(404).json({ success: false, message: "No customer with this mobile number" });
    return res.json({ success: true, data: adminCard(c, await totalsFor(mobile)) });
  } catch (e) {
    console.error("Card fetch error:", e);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

// POST /cards/:mobile/issue { reissue } — issue a card, or replace a lost one (the old QR stops working)
router.post("/:mobile/issue", ...admin, async (req, res) => {
  try {
    const { mobile } = req.params;
    if (!isMobile(mobile)) return res.status(400).json({ success: false, message: "Invalid mobile number" });
    const c = await profileFor(mobile);
    if (!c) return res.status(404).json({ success: false, message: "No customer with this mobile number" });
    if (c.cardToken && !req.body?.reissue) {
      return res.json({ success: true, message: "Card already issued", data: adminCard(c, await totalsFor(mobile)) });
    }
    for (let i = 0; i < 3; i++) {
      c.cardToken = newToken();
      if (!c.cardNumber || req.body?.reissue) c.cardNumber = newCardNumber();
      c.cardIssuedAt = new Date();
      try {
        await c.save();
        break;
      } catch (e) {
        if (e.code !== 11000 || i === 2) throw e;
      }
    }
    return res.json({
      success: true,
      message: req.body?.reissue ? "New card issued — the old card's QR no longer works" : "Card issued",
      data: adminCard(c, await totalsFor(mobile)),
    });
  } catch (e) {
    console.error("Card issue error:", e);
    return res.status(500).json({ success: false, message: "Could not issue the card" });
  }
});

// ── Public (QR on the card) ──────────────────────────────────

const publicLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 120,
  keyGenerator: (req) => ipKeyGenerator(req.ip),
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: "Too many requests, please try again later" },
});

const cardByToken = async (token) => {
  if (!TOKEN_RX.test(String(token || ""))) return null;
  return Customer.findOne({ cardToken: token }).lean();
};

// GET /cards/public/:token — the card holder's purchases and their available offers
router.get("/public/:token", publicLimiter, async (req, res) => {
  try {
    const c = await cardByToken(req.params.token);
    if (!c) return res.status(404).json({ success: false, message: "This card is not valid. It may have been replaced." });

    const now = new Date();
    const [stats, bills, coupons, settings] = await Promise.all([
      totalsFor(c.mobile),
      Bill.find({ mobileNumber: c.mobile, status: { $ne: "failed" } })
        .select("invoiceNumber createdAt billType products totalAmount discountAmount itemDiscountAmount couponCode paymentMethod status")
        .sort({ createdAt: -1 })
        .limit(100)
        .lean(),
      Coupon.find({
        active: true,
        $and: [
          { $or: [{ validTo: null }, { validTo: { $gte: now } }] },
          { $or: [{ validFrom: null }, { validFrom: { $lte: now } }] },
        ],
      }).sort({ createdAt: -1 }).limit(30).lean(),
      Settings.findOne().select("shopName phoneNumber address").lean(),
    ]);

    // Offers this customer can still use (not used up overall, and under their own per-customer limit)
    const used = await Bill.aggregate([
      { $match: { mobileNumber: c.mobile, couponCode: { $in: coupons.map((x) => x.code) } } },
      { $group: { _id: "$couponCode", n: { $sum: 1 } } },
    ]);
    const usedBy = Object.fromEntries(used.map((u) => [u._id, u.n]));
    const offers = coupons
      .filter((x) => !(x.usageLimit > 0 && x.usedCount >= x.usageLimit))
      .filter((x) => !(x.perCustomerLimit > 0 && (usedBy[x.code] || 0) >= x.perCustomerLimit))
      .map((x) => ({
        code: x.code,
        title: offerText(x),
        description: x.description || "",
        minBill: x.minBill || 0,
        validTo: x.validTo || null,
        billTypes: x.billTypes || [],
        usesLeft: x.perCustomerLimit > 0 ? x.perCustomerLimit - (usedBy[x.code] || 0) : null,
      }));

    return res.json({
      success: true,
      data: {
        member: {
          name: c.name,
          mobile: `•••••• ${c.mobile.slice(-4)}`,
          cardNumber: c.cardNumber,
          memberSince: stats.firstOrderAt || c.createdAt,
        },
        shop: { name: settings?.shopName || "Ifrutico", phone: settings?.phoneNumber || "", address: settings?.address || "" },
        stats,
        bills: bills.map((b) => ({
          id: b._id,
          invoiceNumber: b.invoiceNumber,
          date: b.createdAt,
          billType: b.billType || "retail",
          items: (b.products || []).map((p) => ({ name: p.itemName, qty: lineText(p), total: p.total })),
          total: b.totalAmount,
          saved: Number(((b.discountAmount || 0) + (b.itemDiscountAmount || 0)).toFixed(2)),
          couponCode: b.couponCode || null,
          paymentMethod: b.paymentMethod,
          status: b.status,
        })),
        offers,
      },
    });
  } catch (e) {
    console.error("Public card error:", e);
    return res.status(500).json({ success: false, message: "Something went wrong" });
  }
});

// GET /cards/public/:token/bills/:id/pdf — invoice PDF, only for the card holder's own bills
router.get("/public/:token/bills/:id/pdf", publicLimiter, async (req, res) => {
  try {
    const c = await cardByToken(req.params.token);
    if (!c) return res.status(404).json({ success: false, message: "This card is not valid" });
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ success: false, message: "Invalid bill" });
    const bill = await Bill.findOne({ _id: req.params.id, mobileNumber: c.mobile, status: { $ne: "failed" } }).lean();
    if (!bill) return res.status(404).json({ success: false, message: "Bill not found" });

    const settings = await Settings.findOne({ userId: bill.billedBy }).lean();
    const pdf = await buildInvoicePdf(bill, settings);
    const inline = req.query.download !== "1";
    res.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="Invoice_${bill.invoiceNumber}.pdf"`,
      "Content-Length": pdf.length,
      "Cache-Control": "private, no-store",
    });
    return res.send(pdf);
  } catch (e) {
    console.error("Public invoice error:", e);
    return res.status(500).json({ success: false, message: "Could not generate invoice PDF" });
  }
});

module.exports = router;

// Bookable "unlimited" offers: admin creates them (shown as a hero slide while on), customers book a branch,
// visit date and number of people and pay with Razorpay, then get a QR ticket by email.
// Staff and admins scan / type the ticket to redeem it once at the counter.
const router = require("express").Router();
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const Joi = require("joi");
const mongoose = require("mongoose");
const { rateLimit } = require("express-rate-limit");

const Offer = require("../models/Offer.model");
const OfferBooking = require("../models/OfferBooking.model");
const StoreLocation = require("../models/StoreLocation.model");
const Salesperson = require("../models/Salesperson.model");
const { verifyToken } = require("../middleware/auth.middleware");
const { authorizeRoles } = require("../middleware/role.middleware");
const { validateObjectId } = require("../middleware/publicSubmit.middleware");
const { offerUpload } = require("../middleware/upload.middleware");
const razorpay = require("../utils/razorpay");
const { sendTicketEmail, ticketUrl } = require("../utils/offerMail");

const admin = [verifyToken, authorizeRoles("admin")];
const counter = [verifyToken, authorizeRoles("admin", "staff")];

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const TOKEN_RX = /^[A-Za-z0-9_-]{32}$/;
const PENDING_HOLD_MS = 20 * 60 * 1000; // an unpaid checkout holds its spots this long
const todayIST = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
const isRealDate = (s) => YMD.test(s) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;

const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O/1/I/L
const newCode = () => {
  let s = "";
  for (let i = 0; i < 8; i++) s += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return `FR-${s.slice(0, 4)}-${s.slice(4)}`;
};
const newToken = () => crypto.randomBytes(24).toString("base64url");

// ── Uploads ──────────────────────────────────────────────────
const uploadsDir = path.resolve(__dirname, "..", "uploads", "offers");
const uploaded = (req, field) => (req.files?.[field]?.[0] ? `/uploads/offers/${req.files[field][0].filename}` : undefined);
const removeFile = (url) => {
  if (!url) return;
  const full = path.resolve(__dirname, "..", `.${url}`);
  if (full.startsWith(uploadsDir + path.sep)) fs.unlink(full, () => {});
};
const discardUploads = (req) => { removeFile(uploaded(req, "image")); removeFile(uploaded(req, "mobileImage")); };
const withImages = (req, res, next) =>
  offerUpload.fields([{ name: "image", maxCount: 1 }, { name: "mobileImage", maxCount: 1 }])(req, res, (err) => {
    if (err) {
      discardUploads(req);
      return res.status(400).json({ success: false, message: err.code === "LIMIT_FILE_SIZE" ? "Image must be under 6 MB" : err.message });
    }
    next();
  });

// ── Shared helpers ───────────────────────────────────────────
const BRANCH_FIELDS = "name area city address phone hours mapLink photo kind isActive";
const PUBLIC_OFFER_FIELDS = "title tagline description highlights terms image mobileImage pricePerPerson originalPrice branches startDate endDate maxPeoplePerBooking capacityPerDay";

// Open = bookings on, and at least one bookable day left
const openFilter = () => ({ isActive: true, endDate: { $gte: todayIST() } });

const publicOffer = (o) => ({
  _id: o._id,
  title: o.title,
  tagline: o.tagline,
  description: o.description,
  highlights: o.highlights || [],
  terms: o.terms,
  image: o.image,
  mobileImage: o.mobileImage,
  pricePerPerson: o.pricePerPerson,
  originalPrice: o.originalPrice > o.pricePerPerson ? o.originalPrice : 0,
  startDate: o.startDate,
  endDate: o.endDate,
  minDate: o.startDate > todayIST() ? o.startDate : todayIST(),
  maxPeoplePerBooking: o.maxPeoplePerBooking,
  branches: (o.branches || []).filter((b) => b && b.isActive !== false).map((b) => ({
    _id: b._id, name: b.name, area: b.area, city: b.city, address: b.address, phone: b.phone, hours: b.hours, mapLink: b.mapLink, photo: b.photo,
  })),
});

// People already holding spots at a branch on a day (paid + recent unpaid checkouts)
const reservedPeople = async (offerId, branchId, visitDate, excludeId) => {
  const [r] = await OfferBooking.aggregate([
    {
      $match: {
        offer: new mongoose.Types.ObjectId(String(offerId)),
        branch: new mongoose.Types.ObjectId(String(branchId)),
        visitDate,
        ...(excludeId ? { _id: { $ne: excludeId } } : {}),
        $or: [{ status: "paid" }, { status: "pending", createdAt: { $gte: new Date(Date.now() - PENDING_HOLD_MS) } }],
      },
    },
    { $group: { _id: null, people: { $sum: "$people" } } },
  ]);
  return r?.people || 0;
};

const deliverTicket = async (booking) => {
  try {
    await sendTicketEmail(booking);
    await OfferBooking.updateOne({ _id: booking._id }, { $set: { emailSentAt: new Date() }, $unset: { emailError: 1 } });
    return true;
  } catch (err) {
    console.error("Offer ticket email failed:", err.message);
    await OfferBooking.updateOne({ _id: booking._id }, { $set: { emailError: String(err.message || "Send failed").slice(0, 300) } });
    return false;
  }
};

// Idempotent: only the first caller (checkout handler, status check or webhook) flips it to paid and sends the email
const markPaid = async (filter, { paymentId, method }) => {
  const set = { status: "paid", paidAt: new Date(), "razorpay.paymentId": paymentId };
  if (method) set["razorpay.method"] = method;
  const flipped = await OfferBooking.findOneAndUpdate({ ...filter, status: { $ne: "paid" } }, { $set: set }, { returnDocument: "after" });
  if (flipped) {
    deliverTicket(flipped); // don't make the customer wait on SMTP
    return flipped;
  }
  return OfferBooking.findOne(filter);
};

// Asks Razorpay whether a pending booking's order has a successful payment (covers a closed tab / failed callback)
const reconcile = async (booking) => {
  if (booking.status === "paid" || !booking.razorpay?.orderId || !razorpay.isConfigured()) return booking;
  try {
    const { items = [] } = await razorpay.fetchOrderPayments(booking.razorpay.orderId);
    const ok = items.find((p) => p.status === "captured" || p.status === "authorized");
    if (ok) return markPaid({ _id: booking._id }, { paymentId: ok.id, method: ok.method });
  } catch (err) {
    console.error("Razorpay reconcile failed:", err.message);
  }
  return booking;
};

const ticketView = (b) => ({
  code: b.code,
  token: b.token,
  status: b.status,
  offerTitle: b.offerTitle,
  pricePerPerson: b.pricePerPerson,
  branch: b.branchInfo,
  visitDate: b.visitDate,
  people: b.people,
  amount: b.amount,
  customer: { name: b.customer.name, email: b.customer.email, mobile: b.customer.mobile },
  paymentId: b.razorpay?.paymentId || null,
  paidAt: b.paidAt || null,
  redeemedAt: b.redeemedAt || null,
  createdAt: b.createdAt,
});

// ── Public ───────────────────────────────────────────────────
const bookLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 15, standardHeaders: true, legacyHeaders: false,
  message: { success: false, message: "Too many booking attempts. Please try again in a few minutes." },
});
const publicLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false,
  message: { success: false, message: "Too many requests, please try again later." },
});

// GET /offers/public — open offers (landing page / hero)
router.get("/public", publicLimiter, async (req, res) => {
  try {
    const list = await Offer.find(openFilter()).select(PUBLIC_OFFER_FIELDS + " showInHero")
      .populate("branches", BRANCH_FIELDS).sort({ sortOrder: 1, createdAt: -1 }).lean();
    res.set("Cache-Control", "public, max-age=60");
    return res.json({
      success: true,
      data: list.map((o) => ({ ...publicOffer(o), showInHero: o.showInHero })).filter((o) => o.branches.length),
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Server error." });
  }
});

// GET /offers/public/ticket/:token — the customer's ticket (also re-checks a pending payment with Razorpay)
router.get("/public/ticket/:token", publicLimiter, async (req, res) => {
  if (!TOKEN_RX.test(req.params.token)) return res.status(404).json({ success: false, message: "Ticket not found." });
  try {
    let b = await OfferBooking.findOne({ token: req.params.token });
    if (!b) return res.status(404).json({ success: false, message: "Ticket not found." });
    if (b.status === "pending") b = await reconcile(b);
    return res.json({ success: true, data: ticketView(b) });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Server error." });
  }
});

// GET /offers/public/:id — one open offer for its booking page
router.get("/public/:id", publicLimiter, validateObjectId, async (req, res) => {
  try {
    const o = await Offer.findOne({ _id: req.params.id, ...openFilter() }).select(PUBLIC_OFFER_FIELDS)
      .populate("branches", BRANCH_FIELDS).lean();
    const data = o && publicOffer(o);
    if (!data || !data.branches.length) return res.status(404).json({ success: false, message: "This offer has ended or is not available." });
    return res.json({ success: true, data, paymentsEnabled: razorpay.isConfigured() });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Server error." });
  }
});

const bookSchema = Joi.object({
  branchId: Joi.string().hex().length(24).required().messages({ "any.required": "Please choose a branch." }),
  visitDate: Joi.string().pattern(YMD).required().messages({ "string.pattern.base": "Please choose a visit date.", "any.required": "Please choose a visit date." }),
  people: Joi.number().integer().min(1).max(500).required(),
  name: Joi.string().trim().min(2).max(80).required().messages({ "string.min": "Please enter your name.", "any.required": "Please enter your name." }),
  email: Joi.string().trim().lowercase().email({ tlds: { allow: false } }).max(120).required().messages({ "string.email": "Please enter a valid email address.", "any.required": "Please enter your email." }),
  mobile: Joi.string().trim().pattern(/^[6-9][0-9]{9}$/).required().messages({ "string.pattern.base": "Please enter a valid 10-digit mobile number.", "any.required": "Please enter your mobile number." }),
});

// POST /offers/public/:id/book — creates a pending booking + Razorpay order; the price is always computed here
router.post("/public/:id/book", bookLimiter, validateObjectId, async (req, res) => {
  if (!razorpay.isConfigured()) {
    return res.status(503).json({ success: false, message: "Online booking is not available right now. Please contact the branch." });
  }
  const { error, value } = bookSchema.validate(req.body, { stripUnknown: true });
  if (error) return res.status(400).json({ success: false, message: error.details[0].message });
  try {
    const offer = await Offer.findOne({ _id: req.params.id, ...openFilter() }).lean();
    if (!offer) return res.status(404).json({ success: false, message: "This offer has ended or is not available." });
    if (!offer.branches.some((b) => String(b) === value.branchId)) {
      return res.status(400).json({ success: false, message: "This offer is not available at the selected branch." });
    }
    const branch = await StoreLocation.findOne({ _id: value.branchId, isActive: true }).lean();
    if (!branch) return res.status(400).json({ success: false, message: "The selected branch is not available." });

    const min = offer.startDate > todayIST() ? offer.startDate : todayIST();
    if (!isRealDate(value.visitDate) || value.visitDate < min || value.visitDate > offer.endDate) {
      return res.status(400).json({ success: false, message: "Please choose a date within the offer period." });
    }
    if (value.people > offer.maxPeoplePerBooking) {
      return res.status(400).json({ success: false, message: `You can book up to ${offer.maxPeoplePerBooking} people at a time.` });
    }
    if (offer.capacityPerDay > 0) {
      const left = offer.capacityPerDay - (await reservedPeople(offer._id, branch._id, value.visitDate));
      if (value.people > left) {
        return res.status(409).json({
          success: false,
          message: left > 0 ? `Only ${left} spot${left === 1 ? "" : "s"} left at this branch on that day.` : "This branch is fully booked on that day. Please pick another date or branch.",
        });
      }
    }

    const amount = offer.pricePerPerson * value.people;
    let booking;
    for (let i = 0; i < 4 && !booking; i++) {
      try {
        booking = await OfferBooking.create({
          code: newCode(),
          token: newToken(),
          offer: offer._id,
          offerTitle: offer.title,
          pricePerPerson: offer.pricePerPerson,
          branch: branch._id,
          branchInfo: { name: branch.name, area: branch.area, city: branch.city, address: branch.address, phone: branch.phone, hours: branch.hours, mapLink: branch.mapLink },
          visitDate: value.visitDate,
          people: value.people,
          amount,
          customer: { name: value.name, email: value.email, mobile: value.mobile },
        });
      } catch (e) {
        if (e.code !== 11000) throw e; // code/token collision → retry
      }
    }

    let order;
    try {
      order = await razorpay.createOrder({
        amount: Math.round(amount * 100),
        receipt: booking.code,
        notes: { booking: booking.code, offer: offer.title.slice(0, 200), branch: branch.name.slice(0, 200), visitDate: value.visitDate, people: String(value.people) },
      });
    } catch (err) {
      await OfferBooking.deleteOne({ _id: booking._id });
      console.error("Razorpay order failed:", err.message);
      return res.status(502).json({ success: false, message: "Could not start the payment. Please try again." });
    }
    booking.razorpay = { orderId: order.id };
    await booking.save();

    return res.status(201).json({
      success: true,
      data: {
        token: booking.token,
        code: booking.code,
        amount,
        razorpay: { keyId: razorpay.keyId(), orderId: order.id, amount: order.amount, currency: order.currency },
        prefill: { name: value.name, email: value.email, contact: value.mobile },
      },
    });
  } catch (err) {
    console.error("Offer booking failed:", err);
    return res.status(500).json({ success: false, message: "Server error." });
  }
});

// POST /offers/public/verify — Razorpay Checkout success handler payload
router.post("/public/verify", bookLimiter, async (req, res) => {
  const { error, value } = Joi.object({
    token: Joi.string().pattern(TOKEN_RX).required(),
    orderId: Joi.string().max(64).required(),
    paymentId: Joi.string().max(64).required(),
    signature: Joi.string().hex().max(128).required(),
  }).validate(req.body, { stripUnknown: true });
  if (error) return res.status(400).json({ success: false, message: "Invalid payment details." });
  try {
    const b = await OfferBooking.findOne({ token: value.token, "razorpay.orderId": value.orderId });
    if (!b) return res.status(404).json({ success: false, message: "Booking not found." });
    if (!razorpay.verifyPaymentSignature(value)) {
      return res.status(400).json({ success: false, message: "Payment could not be verified. If money was deducted, it will be confirmed shortly or refunded by Razorpay." });
    }
    const paid = await markPaid({ _id: b._id }, { paymentId: value.paymentId });
    return res.json({ success: true, data: ticketView(paid), message: "Payment successful. Your ticket has been emailed." });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Server error." });
  }
});

// Razorpay webhook (payment.captured / order.paid). Mounted in index.js with a raw body parser.
const webhook = async (req, res) => {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from("");
  if (!razorpay.verifyWebhookSignature(raw, req.get("x-razorpay-signature"))) return res.status(400).json({ success: false });
  try {
    const evt = JSON.parse(raw.toString("utf8"));
    const p = evt?.payload?.payment?.entity;
    if (["payment.captured", "payment.authorized", "order.paid"].includes(evt.event) && p?.order_id) {
      await markPaid({ "razorpay.orderId": p.order_id }, { paymentId: p.id, method: p.method });
    }
  } catch (err) {
    console.error("Razorpay webhook error:", err.message);
  }
  return res.json({ success: true });
};

// ── Counter: staff + admin redeem ────────────────────────────

// Accepts a scanned ticket link, the raw token, or the typed code (any case, with or without dashes)
const findByCodeOrToken = (input) => {
  const s = String(input || "").trim();
  const fromUrl = s.match(/offer-ticket\/([A-Za-z0-9_-]{32})/);
  if (fromUrl) return OfferBooking.findOne({ token: fromUrl[1] });
  if (TOKEN_RX.test(s)) return OfferBooking.findOne({ token: s });
  const c = s.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (/^FR[A-Z0-9]{8}$/.test(c)) return OfferBooking.findOne({ code: `FR-${c.slice(2, 6)}-${c.slice(6)}` });
  return null;
};

const counterView = (b) => ({
  _id: b._id,
  ...ticketView(b),
  isToday: b.visitDate === todayIST(),
  today: todayIST(),
  redeemedByName: b.redeemedByName || null,
  redeemNote: b.redeemNote || "",
});

// GET /offers/redeem/lookup?q=… — what the counter sees after scanning
router.get("/redeem/lookup", ...counter, async (req, res) => {
  try {
    const q = findByCodeOrToken(req.query.q);
    let b = q && await q;
    if (!b) return res.status(404).json({ success: false, message: "No booking found for this code." });
    if (b.status === "pending") b = await reconcile(b);
    return res.json({ success: true, data: counterView(b) });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Server error." });
  }
});

// POST /offers/redeem/:id { force, note } — mark used (once). Another day's ticket needs force=true.
router.post("/redeem/:id", ...counter, validateObjectId, async (req, res) => {
  const { error, value } = Joi.object({ force: Joi.boolean().default(false), note: Joi.string().trim().max(200).allow("") })
    .validate(req.body || {}, { stripUnknown: true });
  if (error) return res.status(400).json({ success: false, message: error.details[0].message });
  try {
    const b = await OfferBooking.findById(req.params.id);
    if (!b) return res.status(404).json({ success: false, message: "Booking not found." });
    if (b.status !== "paid") return res.status(409).json({ success: false, reason: "unpaid", message: "This booking has not been paid. Do not redeem it." });
    if (b.redeemedAt) {
      return res.status(409).json({ success: false, reason: "redeemed", message: `Already redeemed${b.redeemedByName ? ` by ${b.redeemedByName}` : ""}.`, data: counterView(b) });
    }
    if (b.visitDate !== todayIST() && !value.force) {
      return res.status(409).json({ success: false, reason: "date", message: "This ticket is booked for a different day.", data: counterView(b) });
    }
    const me = await Salesperson.findById(req.user.id).select("name").lean();
    const done = await OfferBooking.findOneAndUpdate(
      { _id: b._id, status: "paid", redeemedAt: { $exists: false } },
      { $set: { redeemedAt: new Date(), redeemedBy: req.user.id, redeemedByName: me?.name || "Staff", redeemNote: value.note || "" } },
      { returnDocument: "after" },
    );
    if (!done) return res.status(409).json({ success: false, reason: "redeemed", message: "Already redeemed." });
    return res.json({ success: true, data: counterView(done), message: `Redeemed for ${done.people} ${done.people === 1 ? "person" : "people"}.` });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Server error." });
  }
});

// GET /offers/redeem/recent — today's redemptions (counter screen list)
router.get("/redeem/recent", ...counter, async (req, res) => {
  try {
    const since = new Date(`${todayIST()}T00:00:00+05:30`);
    const list = await OfferBooking.find({ redeemedAt: { $gte: since } }).sort({ redeemedAt: -1 }).limit(30).lean();
    return res.json({ success: true, data: list.map(counterView) });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Server error." });
  }
});

// ── Admin: bookings ──────────────────────────────────────────
const bookingFilter = (q) => {
  const f = {};
  if (q.offer && mongoose.isValidObjectId(q.offer)) f.offer = q.offer;
  if (q.branch && mongoose.isValidObjectId(q.branch)) f.branch = q.branch;
  if (q.status === "pending") f.status = "pending";
  else if (q.status !== "all") f.status = "paid";
  if (q.redeemed === "yes") f.redeemedAt = { $exists: true };
  if (q.redeemed === "no") f.redeemedAt = { $exists: false };
  if (YMD.test(q.from || "") || YMD.test(q.to || "")) {
    f.visitDate = {};
    if (YMD.test(q.from || "")) f.visitDate.$gte = q.from;
    if (YMD.test(q.to || "")) f.visitDate.$lte = q.to;
  }
  const s = String(q.q || "").trim().slice(0, 60);
  if (s) {
    const rx = new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    f.$or = [{ code: rx }, { "customer.name": rx }, { "customer.mobile": rx }, { "customer.email": rx }, { "razorpay.paymentId": rx }];
  }
  return f;
};

const adminBooking = (b) => ({
  ...counterView(b),
  offer: b.offer,
  branchId: b.branch,
  orderId: b.razorpay?.orderId || null,
  method: b.razorpay?.method || null,
  emailSentAt: b.emailSentAt || null,
  emailError: b.emailError || null,
  ticketUrl: ticketUrl(b.token),
});

// GET /offers/bookings?offer&branch&status(paid|pending|all)&redeemed(yes|no)&from&to&q&page&limit
router.get("/bookings", ...admin, async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 25));
  try {
    const f = bookingFilter(req.query);
    const paidOnly = { ...f, status: "paid" };
    const [rows, total, [sum]] = await Promise.all([
      OfferBooking.find(f).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      OfferBooking.countDocuments(f),
      OfferBooking.aggregate([
        { $match: paidOnly },
        { $group: {
          _id: null, bookings: { $sum: 1 }, people: { $sum: "$people" }, revenue: { $sum: "$amount" },
          redeemed: { $sum: { $cond: [{ $ifNull: ["$redeemedAt", false] }, 1, 0] } },
          redeemedPeople: { $sum: { $cond: [{ $ifNull: ["$redeemedAt", false] }, "$people", 0] } },
        } },
      ]),
    ]);
    return res.json({
      success: true,
      data: rows.map(adminBooking),
      pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
      summary: { bookings: sum?.bookings || 0, people: sum?.people || 0, revenue: sum?.revenue || 0, redeemed: sum?.redeemed || 0, redeemedPeople: sum?.redeemedPeople || 0 },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Server error." });
  }
});

// POST /offers/bookings/:id/resend — email the ticket again
router.post("/bookings/:id/resend", ...admin, validateObjectId, async (req, res) => {
  try {
    const b = await OfferBooking.findById(req.params.id);
    if (!b) return res.status(404).json({ success: false, message: "Booking not found." });
    if (b.status !== "paid") return res.status(409).json({ success: false, message: "Only paid bookings have a ticket." });
    const ok = await deliverTicket(b);
    return ok ? res.json({ success: true, message: `Ticket sent to ${b.customer.email}` })
      : res.status(502).json({ success: false, message: "Could not send the email. Check the mail settings and try again." });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Server error." });
  }
});

// POST /offers/bookings/:id/check-payment — ask Razorpay about a pending booking
router.post("/bookings/:id/check-payment", ...admin, validateObjectId, async (req, res) => {
  try {
    const b = await OfferBooking.findById(req.params.id);
    if (!b) return res.status(404).json({ success: false, message: "Booking not found." });
    const after = await reconcile(b);
    return res.json({ success: true, data: adminBooking(after), message: after.status === "paid" ? "Payment found: booking confirmed and ticket emailed." : "No successful payment for this booking yet." });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Server error." });
  }
});

// POST /offers/bookings/:id/unredeem — undo a mistaken redemption
router.post("/bookings/:id/unredeem", ...admin, validateObjectId, async (req, res) => {
  try {
    const b = await OfferBooking.findByIdAndUpdate(req.params.id,
      { $unset: { redeemedAt: 1, redeemedBy: 1, redeemedByName: 1, redeemNote: 1 } }, { returnDocument: "after" });
    if (!b) return res.status(404).json({ success: false, message: "Booking not found." });
    return res.json({ success: true, data: adminBooking(b), message: "Redemption undone. The ticket can be used again." });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Server error." });
  }
});

// ── Admin: offers ────────────────────────────────────────────
const str = (max) => Joi.string().trim().max(max).allow("");
const offerSchema = Joi.object({
  title: Joi.string().trim().min(2).max(100).required(),
  tagline: str(160),
  description: str(2000),
  highlights: str(1500),                        // one per line
  terms: str(3000),
  pricePerPerson: Joi.number().integer().min(1).max(100000).required(),
  originalPrice: Joi.number().integer().min(0).max(100000).default(0),
  branches: Joi.string().trim().pattern(/^[a-f0-9]{24}(,[a-f0-9]{24})*$/).required()
    .messages({ "string.pattern.base": "Choose at least one branch.", "any.required": "Choose at least one branch.", "string.empty": "Choose at least one branch." }),
  startDate: Joi.string().pattern(YMD).required().messages({ "string.pattern.base": "Choose a start date." }),
  endDate: Joi.string().pattern(YMD).required().messages({ "string.pattern.base": "Choose an end date." }),
  maxPeoplePerBooking: Joi.number().integer().min(1).max(500).default(20),
  capacityPerDay: Joi.number().integer().min(0).max(100000).default(0),
  isActive: Joi.boolean().default(true),
  showInHero: Joi.boolean().default(true),
  removeMobileImage: Joi.boolean(),
});

const parseOffer = async (body) => {
  const { error, value } = offerSchema.validate(body, { stripUnknown: true });
  if (error) return { error: error.details[0].message };
  if (!isRealDate(value.startDate) || !isRealDate(value.endDate)) return { error: "Please enter valid dates." };
  if (value.endDate < value.startDate) return { error: "End date must be on or after the start date." };
  const ids = [...new Set(value.branches.split(","))];
  const found = await StoreLocation.countDocuments({ _id: { $in: ids } });
  if (found !== ids.length) return { error: "One of the selected branches no longer exists." };
  const { removeMobileImage, ...fields } = value;
  return {
    removeMobileImage,
    fields: {
      ...fields,
      branches: ids,
      highlights: (value.highlights || "").split("\n").map((s) => s.trim()).filter(Boolean).slice(0, 12),
    },
  };
};

// GET /offers — all offers with booking stats
router.get("/", ...admin, async (req, res) => {
  try {
    const [offers, stats] = await Promise.all([
      Offer.find().populate("branches", "name area city isActive").sort({ sortOrder: 1, createdAt: -1 }).lean(),
      OfferBooking.aggregate([
        { $match: { status: "paid" } },
        { $group: {
          _id: "$offer", bookings: { $sum: 1 }, people: { $sum: "$people" }, revenue: { $sum: "$amount" },
          redeemed: { $sum: { $cond: [{ $ifNull: ["$redeemedAt", false] }, 1, 0] } },
        } },
      ]),
    ]);
    const byId = Object.fromEntries(stats.map((s) => [String(s._id), s]));
    const today = todayIST();
    return res.json({
      success: true,
      paymentsEnabled: razorpay.isConfigured(),
      data: offers.map((o) => ({
        ...o,
        expired: o.endDate < today,
        stats: { bookings: 0, people: 0, revenue: 0, redeemed: 0, ...(byId[String(o._id)] || {}), _id: undefined },
      })),
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Server error." });
  }
});

// POST /offers — create (multipart: fields + required "image")
router.post("/", ...admin, withImages, async (req, res) => {
  const image = uploaded(req, "image");
  if (!image) { discardUploads(req); return res.status(400).json({ success: false, message: "Please upload a banner image." }); }
  try {
    const parsed = await parseOffer(req.body);
    if (parsed.error) { discardUploads(req); return res.status(400).json({ success: false, message: parsed.error }); }
    const doc = await Offer.create({ ...parsed.fields, image, mobileImage: uploaded(req, "mobileImage") || "" });
    return res.status(201).json({ success: true, data: doc, message: "Offer created." });
  } catch (err) {
    discardUploads(req);
    return res.status(500).json({ success: false, message: "Server error." });
  }
});

// PUT /offers/:id — update (multipart; new files replace old ones)
router.put("/:id", ...admin, validateObjectId, withImages, async (req, res) => {
  try {
    const parsed = await parseOffer(req.body);
    if (parsed.error) { discardUploads(req); return res.status(400).json({ success: false, message: parsed.error }); }
    const doc = await Offer.findById(req.params.id);
    if (!doc) { discardUploads(req); return res.status(404).json({ success: false, message: "Offer not found." }); }
    const old = { image: doc.image, mobileImage: doc.mobileImage };
    Object.assign(doc, parsed.fields);
    const image = uploaded(req, "image");
    const mobileImage = uploaded(req, "mobileImage");
    if (image) doc.image = image;
    if (mobileImage) doc.mobileImage = mobileImage;
    else if (parsed.removeMobileImage) doc.mobileImage = "";
    await doc.save();
    if (old.image !== doc.image) removeFile(old.image);
    if (old.mobileImage && old.mobileImage !== doc.mobileImage) removeFile(old.mobileImage);
    return res.json({ success: true, data: doc, message: "Offer updated." });
  } catch (err) {
    discardUploads(req);
    return res.status(500).json({ success: false, message: "Server error." });
  }
});

// PATCH /offers/:id/flags — { isActive?, showInHero? }
router.patch("/:id/flags", ...admin, validateObjectId, async (req, res) => {
  const { error, value } = Joi.object({ isActive: Joi.boolean(), showInHero: Joi.boolean() }).min(1).validate(req.body);
  if (error) return res.status(400).json({ success: false, message: error.details[0].message });
  try {
    const doc = await Offer.findByIdAndUpdate(req.params.id, { $set: value }, { returnDocument: "after" });
    if (!doc) return res.status(404).json({ success: false, message: "Offer not found." });
    const message = "isActive" in value
      ? (value.isActive ? "Bookings opened" : "Bookings closed")
      : (value.showInHero ? "Shown in the website hero" : "Removed from the website hero");
    return res.json({ success: true, data: doc, message });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Server error." });
  }
});

// DELETE /offers/:id — only while nobody has paid for it (otherwise close bookings instead)
router.delete("/:id", ...admin, validateObjectId, async (req, res) => {
  try {
    if (await OfferBooking.exists({ offer: req.params.id, status: "paid" })) {
      return res.status(409).json({ success: false, message: "This offer has paid bookings, so it can't be deleted. Turn bookings off instead." });
    }
    const doc = await Offer.findByIdAndDelete(req.params.id);
    if (!doc) return res.status(404).json({ success: false, message: "Offer not found." });
    await OfferBooking.deleteMany({ offer: doc._id, status: { $ne: "paid" } });
    removeFile(doc.image);
    removeFile(doc.mobileImage);
    return res.json({ success: true, message: "Offer deleted." });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Server error." });
  }
});

module.exports = router;
module.exports.webhook = webhook;
module.exports.openFilter = openFilter;
module.exports.publicOffer = publicOffer;

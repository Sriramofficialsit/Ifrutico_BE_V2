// First-run setup: creates the first admin account. Run once on a fresh database:  npm run seed:admin
//
// Credentials come from BE/.env (git-ignored), never from this file, so no password is committed:
//   SEED_ADMIN_EMAIL, SEED_ADMIN_PASSWORD   (required)
//   SEED_ADMIN_NAME, SEED_ADMIN_MOBILE      (optional; mobile must be 10 digits)
//
// Does nothing if any admin already exists, so it can never overwrite or reset a real account.
// After it succeeds, delete SEED_ADMIN_PASSWORD from .env and change the password from the app.
require("dotenv").config({ quiet: true });
const mongoose = require("mongoose");
const Salesperson = require("../models/Salesperson.model");

// Same rule the app enforces for passwords (Auth.controller.js)
const PASSWORD_RULE = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]{8,}$/;

const fail = (msg) => {
  console.error(`Admin seed: ${msg}`);
  process.exit(1);
};

(async () => {
  const email = String(process.env.SEED_ADMIN_EMAIL || "").trim().toLowerCase();
  const password = String(process.env.SEED_ADMIN_PASSWORD || "");
  const name = String(process.env.SEED_ADMIN_NAME || "Admin").trim();
  const mobile = String(process.env.SEED_ADMIN_MOBILE || "0000000000").trim();

  if (!process.env.MONGODB_URI) fail("MONGODB_URI is not set in .env");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail("set a valid SEED_ADMIN_EMAIL in .env");
  if (!PASSWORD_RULE.test(password)) {
    fail("SEED_ADMIN_PASSWORD must be 8+ characters with upper and lower case letters, a number and one of @$!%*?& (no other symbols)");
  }
  if (!/^[0-9]{10}$/.test(mobile)) fail("SEED_ADMIN_MOBILE must be 10 digits");

  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
  try {
    const existingAdmin = await Salesperson.findOne({ role: "admin" }).select("email").lean();
    if (existingAdmin) {
      console.log(`Admin seed: skipped — an admin already exists (${existingAdmin.email}). Nothing was changed.`);
      return;
    }
    const taken = await Salesperson.findOne({ $or: [{ email }, { mobile }] }).select("email mobile").lean();
    if (taken) {
      fail(taken.email === email ? `${email} already belongs to a staff account. Promote it to admin instead.` : `mobile ${mobile} is already used by ${taken.email}; set SEED_ADMIN_MOBILE`);
    }

    // The model hashes the password (bcrypt) on save
    await Salesperson.create({ name, email, mobile, password, role: "admin", status: "active" });
    console.log(`Admin seed: created admin ${email}.`);
    console.log("Next: remove SEED_ADMIN_PASSWORD from .env, sign in, and change the password.");
  } finally {
    await mongoose.disconnect();
  }
})().catch((e) => {
  console.error("Admin seed failed:", e.message);
  process.exit(1);
});

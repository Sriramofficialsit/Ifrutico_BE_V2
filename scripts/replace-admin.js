// Replace one admin login with a new one:
//   1. creates the new admin from .env (SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD / SEED_ADMIN_NAME / SEED_ADMIN_MOBILE)
//   2. then deletes ONLY the old account's login record (the SalesPerson document for that email)
//
// Nothing else is touched: bills, login history, activity logs, coupons, campaigns, records and settings all stay.
// (Bills made by the old account keep their data; the app just shows the creator as "Deleted user".)
//
//   npm run admin:replace -- old@example.com          preview only, changes nothing
//   npm run admin:replace -- old@example.com --yes    do it
//
// Safe to re-run: if the new admin already exists it is not recreated or modified; the old account is still removed.
require("dotenv").config({ quiet: true });
const mongoose = require("mongoose");
const Salesperson = require("../models/Salesperson.model");
const BranchStock = require("../models/BranchStock.model");

// Same rule the app enforces for passwords (Auth.controller.js)
const PASSWORD_RULE = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]{8,}$/;
const EMAIL_RULE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const stop = (msg) => {
  console.error(`\nStopped: ${msg}\nNothing was changed.`);
  process.exit(1);
};

(async () => {
  const args = process.argv.slice(2);
  const confirm = args.includes("--yes");
  const oldEmail = String(args.find((a) => !a.startsWith("--")) || "").trim().toLowerCase();

  const newEmail = String(process.env.SEED_ADMIN_EMAIL || "").trim().toLowerCase();
  const password = String(process.env.SEED_ADMIN_PASSWORD || "");
  const name = String(process.env.SEED_ADMIN_NAME || "Admin").trim();
  const mobile = String(process.env.SEED_ADMIN_MOBILE || "").trim();

  if (!process.env.MONGODB_URI) stop("MONGODB_URI is not set in .env");
  if (!EMAIL_RULE.test(oldEmail)) stop("give the old account's email, e.g.  npm run admin:replace -- old@example.com");
  if (!EMAIL_RULE.test(newEmail)) stop("set SEED_ADMIN_EMAIL in .env to the new admin's email");
  if (newEmail === oldEmail) stop("the old email and SEED_ADMIN_EMAIL are the same");

  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
  try {
    const oldUser = await Salesperson.findOne({ email: oldEmail }).select("name email mobile role status").lean();
    const newUser = await Salesperson.findOne({ email: newEmail }).select("name email mobile role status").lean();

    console.log(`Database: ${mongoose.connection.name}\n`);
    console.log(`Old account : ${oldUser ? `${oldUser.email} (${oldUser.name}, ${oldUser.role}, mobile ${oldUser.mobile})` : `${oldEmail} — not found`}`);
    console.log(`New admin   : ${newUser ? `${newUser.email} already exists (${newUser.role})` : `${newEmail} — will be created`}`);

    if (newUser && newUser.role !== "admin") stop(`${newEmail} already exists as a ${newUser.role} account. Promote it to admin from Branch Management instead.`);

    // The new admin reuses the old account's mobile when none is given (mobile must be unique, and the old one is about to go)
    const newMobile = mobile || oldUser?.mobile || "";
    if (!newUser) {
      if (!PASSWORD_RULE.test(password)) {
        stop("SEED_ADMIN_PASSWORD in .env must be 8+ characters with upper and lower case letters, a number and one of @$!%*?& (no other symbols)");
      }
      if (!/^[0-9]{10}$/.test(newMobile)) stop("set SEED_ADMIN_MOBILE in .env to a 10-digit number");
      const mobileOwner = await Salesperson.findOne({ mobile: newMobile }).select("email").lean();
      if (mobileOwner && mobileOwner.email !== oldEmail) stop(`mobile ${newMobile} is already used by ${mobileOwner.email}; set a different SEED_ADMIN_MOBILE`);
    }

    // A branch account may still hold stock; deleting it would orphan that stock, so leave that to the app
    if (oldUser) {
      const held = await BranchStock.countDocuments({ branch: oldUser._id, stock: { $gt: 0 } });
      if (held) stop(`${oldEmail} still holds stock for ${held} product(s) at its branch. Delete it from Branch Management (that returns the stock to central).`);
    }

    console.log("\nPlan:");
    if (!newUser) console.log(`  1. create admin ${newEmail} (name "${name}", mobile ${newMobile})`);
    else console.log(`  1. keep existing admin ${newEmail} as it is`);
    if (oldUser) console.log(`  2. delete the login account ${oldEmail} — bills, logs and all other data are kept`);
    else console.log(`  2. nothing to delete (${oldEmail} is not in the database)`);

    if (!confirm) {
      console.log("\nPreview only. Run again with --yes to apply:");
      console.log(`  npm run admin:replace -- ${oldEmail} --yes`);
      return;
    }

    // 1. Create first, so a failure can never leave you without the new login
    if (!newUser) {
      // Mobile numbers are unique. If the new admin takes over the old account's mobile, the old record has to
      // go first; a full copy is kept and put back exactly as it was if creating the new admin fails.
      if (oldUser && newMobile === oldUser.mobile) {
        const raw = mongoose.connection.db.collection(Salesperson.collection.name);
        const backup = await raw.findOne({ _id: oldUser._id });
        await raw.deleteOne({ _id: oldUser._id });
        try {
          await Salesperson.create({ name, email: newEmail, mobile: newMobile, password, role: "admin", status: "active" });
        } catch (e) {
          await raw.insertOne(backup);
          stop(`could not create ${newEmail} (${e.message}). The old account ${oldEmail} was restored unchanged.`);
        }
        console.log(`\nCreated admin ${newEmail}.`);
        console.log(`Deleted the login account ${oldEmail}. Bills, logs and other data were not touched.`);
        console.log("\nNext: delete SEED_ADMIN_PASSWORD from .env, sign in with the new email and change the password.");
        return;
      }
      await Salesperson.create({ name, email: newEmail, mobile: newMobile, password, role: "admin", status: "active" });
      console.log(`\nCreated admin ${newEmail}.`);
    }

    // 2. Delete only the old login record
    if (oldUser) {
      await Salesperson.deleteOne({ _id: oldUser._id });
      console.log(`Deleted the login account ${oldEmail}. Bills, logs and other data were not touched.`);
    }
    console.log("\nNext: delete SEED_ADMIN_PASSWORD from .env, sign in with the new email and change the password.");
  } finally {
    await mongoose.disconnect();
  }
})().catch((e) => {
  console.error("Failed:", e.message);
  process.exit(1);
});

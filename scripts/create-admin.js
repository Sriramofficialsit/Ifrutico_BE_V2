// Create an admin login account in the database from .env (MONGODB_URI).
//
//   npm run admin:create -- <email> <mobile> "<name>"
//   e.g.  npm run admin:create -- sriramofficial.pro@gmail.com 9876543210 "Sriram"
//
// The password is asked for while you type (hidden), so it never lands in .env, this file or shell history.
// For automation you can instead set ADMIN_PASSWORD in the environment.
// Refuses to touch an existing account: it only ever creates a new one.
require("dotenv").config({ quiet: true });
const readline = require("readline");
const mongoose = require("mongoose");
const Salesperson = require("../models/Salesperson.model");

// Same rules the app enforces (Auth.controller.js / salesperson.controller.js)
const PASSWORD_RULE = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]{8,}$/;
const PASSWORD_HELP = "8+ characters with upper and lower case letters, a number and one of @$!%*?& (no other symbols)";

const stop = (msg) => {
  console.error(`Stopped: ${msg}`);
  process.exit(1);
};

// Prompts without echoing what is typed. Lines are queued as they arrive, so none are lost when input is
// typed ahead or piped in.
let rl = null;
let muted = false;
const lines = [];
const waiters = [];
const askHidden = (question) => {
  if (!rl) {
    rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
    rl._writeToOutput = (s) => { if (!muted) rl.output.write(s); };
    rl.on("line", (line) => {
      muted = false;
      process.stdout.write("\n");
      if (waiters.length) waiters.shift()(line);
      else lines.push(line);
    });
    rl.on("close", () => { while (waiters.length) waiters.shift()(""); });
  }
  muted = false;
  process.stdout.write(question);
  muted = true;
  return lines.length ? Promise.resolve(lines.shift()) : new Promise((resolve) => waiters.push(resolve));
};
const closePrompt = () => { if (rl) rl.close(); };

(async () => {
  const [emailArg, mobileArg, ...nameParts] = process.argv.slice(2);
  const email = String(emailArg || "").trim().toLowerCase();
  const mobile = String(mobileArg || "").trim();
  const name = nameParts.join(" ").trim() || "Admin";

  if (!process.env.MONGODB_URI) stop("MONGODB_URI is not set in .env");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^[0-9]{10}$/.test(mobile)) {
    stop('usage: npm run admin:create -- <email> <10-digit mobile> "<name>"');
  }
  if (name.length < 2 || name.length > 100) stop("name must be 2–100 characters");

  // Check the database before asking for a password
  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
  try {
    const taken = await Salesperson.findOne({ $or: [{ email }, { mobile }] }).select("email mobile role").lean();
    if (taken) {
      stop(taken.email === email
        ? `${email} already has an account (${taken.role}). Use "Forgot password" on the login page to reset it.`
        : `mobile ${mobile} is already used by ${taken.email}`);
    }

    let password = process.env.ADMIN_PASSWORD || "";
    if (!password) {
      password = await askHidden(`Password for ${email}: `);
      if (!PASSWORD_RULE.test(password)) stop(`password must be ${PASSWORD_HELP}`);
      const again = await askHidden("Type it again: ");
      if (again !== password) stop("the two passwords don't match");
    } else if (!PASSWORD_RULE.test(password)) {
      stop(`ADMIN_PASSWORD must be ${PASSWORD_HELP}`);
    }

    // The model hashes the password (bcrypt) before saving
    await Salesperson.create({ name, email, mobile, password, role: "admin", status: "active" });
    console.log(`Created admin ${email} (${name}) in database "${mongoose.connection.name}". You can sign in now.`);
  } finally {
    closePrompt();
    await mongoose.disconnect();
  }
})().catch((e) => {
  console.error("Failed:", e.message);
  process.exit(1);
});

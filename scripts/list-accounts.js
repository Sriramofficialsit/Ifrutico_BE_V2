// Read-only: prints every login account (admins first) from the database in .env.
//   npm run accounts:list            all accounts
//   npm run accounts:list -- admin   admins only
// Never prints passwords (they are stored hashed and not selected here) and changes nothing.
require("dotenv").config({ quiet: true });
const mongoose = require("mongoose");
const Salesperson = require("../models/Salesperson.model");

(async () => {
  if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is not set in .env");
  const roleArg = (process.argv[2] || "").toLowerCase();
  const filter = ["admin", "staff"].includes(roleArg) ? { role: roleArg } : {};

  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
  try {
    const users = await Salesperson.find(filter)
      .select("name email mobile role status lockUntil createdAt")
      .sort({ role: 1, createdAt: 1 }) // "admin" sorts before "staff"
      .lean();

    console.log(`Database: ${mongoose.connection.name} · ${users.length} account(s)${filter.role ? ` with role ${filter.role}` : ""}\n`);
    if (!users.length) return;
    console.table(users.map((u) => ({
      role: u.role,
      email: u.email,
      name: u.name,
      mobile: u.mobile,
      status: u.status,
      locked: u.lockUntil && new Date(u.lockUntil) > new Date() ? `until ${new Date(u.lockUntil).toLocaleString("en-IN")}` : "no",
      created: new Date(u.createdAt).toLocaleString("en-IN"),
    })));
  } finally {
    await mongoose.disconnect();
  }
})().catch((e) => {
  console.error("Could not list accounts:", e.message);
  process.exit(1);
});

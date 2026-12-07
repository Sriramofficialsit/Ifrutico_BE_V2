// Atomic stock updates shared by billing and transfers (central Product.stock and BranchStock.stock).
// Stock is kept to 6 decimals inside MongoDB, so converted fractions (13.333333 scoops, 0.952381 L...) never
// leave float noise. A remainder smaller than DUST is snapped to 0: the screens sell and move at most 3 decimals,
// so anything below half of 0.001 could never be sold and would keep the product from ever reading "out of stock".
const DUST = 0.0005;

const round6 = (expr) => ({ $round: [expr, 6] });

// Filter: there is at least `qty` (within DUST, so the last fraction can always be taken)
const hasStock = (qty) => ({ stock: { $gte: qty - DUST } });

// Pipeline: take `qty`, never below 0, dust snapped to 0. Use with { updatePipeline: true }.
const takeStock = (qty) => [
  { $set: { stock: round6({ $subtract: ["$stock", qty] }) } },
  { $set: { stock: { $cond: [{ $lt: ["$stock", DUST] }, 0, "$stock"] } } },
];

// Pipeline: add `qty` (rounded). Use with { updatePipeline: true }.
const addStock = (qty) => [{ $set: { stock: round6({ $add: [{ $ifNull: ["$stock", 0] }, qty] }) } }];

// What a guarded take really removed, given the stock before it (the whole remainder when only dust would be left)
const takenFrom = (before, qty) => (Number(before) - qty < DUST ? Number(before) : qty);

module.exports = { DUST, hasStock, takeStock, addStock, takenFrom };

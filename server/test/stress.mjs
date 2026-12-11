// Stress test: load a household with years of realistic data, time every read
// endpoint, fire a burst of concurrent requests, and check that the numbers
// still agree at scale. Uses a throwaway database.
//   node test/stress.mjs [transactions=30000]
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { newHousehold, startServer } from "./harness.mjs";

const TOTAL = Number(process.argv[2] ?? 30000);
const srv = await startServer();
const failures = [];
const timings = [];

async function timed(label, fn, budgetMs) {
  const t0 = performance.now();
  const out = await fn();
  const ms = performance.now() - t0;
  timings.push({ label, ms, budgetMs });
  if (ms > budgetMs) failures.push(`${label} took ${ms.toFixed(0)}ms (budget ${budgetMs}ms)`);
  return out;
}

try {
  const { c, cat } = await newHousehold(srv.base, "stress@test.dev");

  // ---- seed: 8 accounts, ~40 merchants, 24 months ----
  const accounts = [];
  for (const [name, type] of [
    ["Checking", "checking"], ["Joint Checking", "checking"], ["Savings", "savings"], ["Cash", "cash"],
    ["Visa", "credit"], ["Amex", "credit"], ["Car Loan", "loan"], ["Brokerage", "investment"]
  ]) {
    accounts.push(await c.post("/api/accounts", { name, type, balance_cents: type === "credit" || type === "loan" ? -350000 : 1500000 }));
  }
  const merchants = [
    ["Landlord", "Rent & Mortgage", -210000, 1], ["PSE&G", "Utilities", -14000, 1], ["Verizon", "Utilities", -8500, 1],
    ["Netflix", "Subscriptions", -1549, 1], ["Spotify", "Subscriptions", -1199, 1], ["Geico", "Insurance", -13200, 1],
    ["Payroll", "Salary", 260000, 2], ["Side gig", "Other Income", 40000, 1]
  ];
  const variable = ["ShopRite", "Wegmans", "Trader Joe", "Shell", "Exxon", "Chipotle", "Starbucks", "Amazon", "Target",
    "Uber", "CVS", "Petco", "Barber", "Movie", "Steam", "Airbnb", "Delta", "Costco", "Home Depot", "Lyft", "Doordash",
    "Dunkin", "Walmart", "Best Buy", "Etsy", "Apple", "Hulu", "Gym", "Dentist", "Pharmacy", "Zelle to Sam", "Venmo"];
  // mulberry32 — small deterministic PRNG (stays in 32-bit integer math)
  let seed = 42;
  const rand = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const rows = new Map(accounts.map((a) => [a.id, []]));
  const now = new Date();
  for (let i = 0; i < TOTAL; i++) {
    const back = Math.floor(rand() * 730);
    const d = new Date(now.getTime() - back * 86400000).toISOString().slice(0, 10);
    const acct = accounts[Math.floor(rand() * 6)]; // spread over checking/savings/cash/cards
    const m = variable[Math.floor(rand() * variable.length)];
    rows.get(acct.id).push({ date: d, amount: (-(rand() * 200 + 1)).toFixed(2), payee: `${m} #${Math.floor(rand() * 9000)}` });
  }
  for (let mo = 0; mo < 24; mo++) {
    const d = new Date(now.getFullYear(), now.getMonth() - mo, 1);
    for (const [payee, , cents, times] of merchants) {
      for (let k = 0; k < times; k++) {
        const day = String(1 + k * 14).padStart(2, "0");
        rows.get(accounts[0].id).push({
          date: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${day}`,
          amount: (cents / 100).toFixed(2),
          payee
        });
      }
    }
  }
  let imported = 0;
  for (const [accountId, list] of rows) {
    for (let i = 0; i < list.length; i += 20000) {
      const r = await timed(`import ${Math.min(20000, list.length - i)} rows`, () =>
        c.post("/api/import", { account_id: accountId, rows: list.slice(i, i + 20000) }), 20000);
      imported += r.imported;
    }
  }
  console.log(`seeded ${imported.toLocaleString()} transactions`);

  // categorize the fixed merchants with rules (exercises the rule engine at scale)
  for (const [payee, catName] of merchants) {
    await timed(`rule ${payee}`, () => c.post("/api/rules", { pattern: payee.toLowerCase(), category_id: cat(catName) }), 3000);
  }
  for (const [p, n] of [["shoprite", "Groceries"], ["wegmans", "Groceries"], ["trader joe", "Groceries"], ["shell", "Transportation"],
    ["exxon", "Transportation"], ["chipotle", "Dining Out"], ["starbucks", "Dining Out"], ["amazon", "Shopping"], ["zelle", "Transfers"]]) {
    await c.post("/api/rules", { pattern: p, category_id: cat(n) });
  }
  await c.put("/api/budgets", {
    items: ["Rent & Mortgage", "Utilities", "Groceries", "Transportation", "Insurance", "Dining Out", "Shopping",
      "Subscriptions", "Debt Payments", "Entertainment", "Travel", "Pets", "Personal Care", "Healthcare", "Gifts & Donations"]
      .map((n, i) => ({ category_id: cat(n), monthly_cents: 5000 + i * 7000 }))
  });
  for (const t of [["Groceries", 3], ["Utilities", 2]]) {
    for (let k = 0; k < t[1]; k++) await c.post("/api/budgets/items", { category_id: cat(t[0]), name: `item ${k}`, amount_cents: 10000 });
  }
  await c.post("/api/debts/import-accounts");
  for (let i = 0; i < 6; i++) await c.post("/api/debts", { name: `Debt ${i}`, balance_cents: 100000 * (i + 1), apr: 5 + i * 4, min_payment_cents: 5000 });
  await c.put("/api/income", { profile: { filing: "single", state: "NJ", jobs: [] }, net_monthly_cents: 480000, gross_monthly_cents: 600000 });

  // ---- read endpoints, timed ----
  const month = now.toISOString().slice(0, 7);
  const reads = [
    ["/api/insights/overview", 1500], ["/api/transactions?limit=100", 800], ["/api/transactions?q=shop&limit=100", 800],
    [`/api/transactions?category_ids=${cat("Groceries")},${cat("Dining Out")}&sort=amount&dir=desc&limit=500`, 800],
    ["/api/transactions?min_cents=5000&max_cents=10000&date_from=2025-01-01&limit=100", 800],
    ["/api/transactions/duplicates", 8000], ["/api/debts/plan", 1500], ["/api/insights/fire", 1500],
    ["/api/insights/budget-suggestions", 1500], ["/api/insights/recurring", 2500], [`/api/insights/spending?month=${month}`, 800],
    ["/api/budgets", 500], ["/api/accounts", 500], ["/api/categories", 500], ["/api/debts", 500], ["/api/trash", 500]
  ];
  const results = {};
  for (const [u, budget] of reads) results[u] = await timed(`GET ${u}`, () => c.get(u), budget);

  // ---- invariants at scale ----
  const ov = results["/api/insights/overview"];
  for (const m of ov.cashflow.slice(-6)) {
    const sp = await c.get(`/api/insights/spending?month=${m.month}`);
    const total = sp.spending.reduce((s, x) => s + x.total_cents, 0);
    if (total !== m.expense_cents) failures.push(`${m.month}: category breakdown ${total} ≠ cashflow ${m.expense_cents}`);
  }
  const plan = results["/api/debts/plan"];
  const budgetSum = plan.cut_candidates.reduce((s, x) => s + x.budget_cents, 0);
  if (budgetSum !== plan.total_budget_cents) failures.push(`plan list ${budgetSum} ≠ budgeted ${plan.total_budget_cents}`);
  if (plan.avg_income_cents !== 480000) failures.push(`plan income ${plan.avg_income_cents} ≠ take-home`);
  if (results["/api/insights/fire"].avg_income_cents !== 480000) failures.push("FIRE income ≠ take-home");
  const groceries = (await c.get("/api/budgets")).find((b) => b.category_id === cat("Groceries"));
  if (groceries.monthly_cents !== 30000) failures.push(`grocery folder total ${groceries.monthly_cents} ≠ 3 items`);
  const debts = await c.get("/api/debts");
  if (debts.filter((d) => d.linked).length !== 3) failures.push(`expected 3 account-linked debts, got ${debts.filter((d) => d.linked).length}`);
  const sub = results["/api/insights/recurring"].items.filter((i) => /netflix|spotify|landlord/i.test(i.payee));
  if (sub.length < 3) failures.push(`recurring detection found ${sub.length}/3 known bills`);
  const totalCount = (await c.get("/api/transactions?limit=1")).total;
  assert.equal(totalCount, imported);

  // ---- concurrency burst: 300 mixed requests at once ----
  const urls = reads.map(([u]) => u).filter((u) => !u.includes("duplicates"));
  const t0 = performance.now();
  const burst = await Promise.allSettled(
    Array.from({ length: 300 }, (_, i) => c.call("GET", urls[i % urls.length]))
  );
  const burstMs = performance.now() - t0;
  const bad = burst.filter((r) => r.status !== "fulfilled" || r.value.status !== 200).length;
  timings.push({ label: "300 concurrent GETs", ms: burstMs, budgetMs: 30000 });
  if (bad) failures.push(`${bad}/300 concurrent requests failed`);

  // concurrent writes against the same budget folder must not lose updates
  const g = cat("Groceries");
  await Promise.all(Array.from({ length: 40 }, (_, i) => c.post("/api/budgets/items", { category_id: g, name: `burst ${i}`, amount_cents: 100 })));
  const folder = (await c.get("/api/budgets")).find((b) => b.category_id === g);
  if (folder.items.length !== 43 || folder.monthly_cents !== 30000 + 4000) {
    failures.push(`concurrent item adds: ${folder.items.length} items, total ${folder.monthly_cents}`);
  }

  // ---- report ----
  console.log("\nendpoint timings:");
  for (const t of timings.sort((a, b) => b.ms - a.ms).slice(0, 25)) {
    console.log(`  ${t.ms > t.budgetMs ? "SLOW" : " ok "} ${t.ms.toFixed(0).padStart(6)}ms  ${t.label}`);
  }
} catch (e) {
  failures.push(`crashed: ${e.stack ?? e}`);
} finally {
  await srv.stop();
}

if (failures.length) {
  console.log(`\n${failures.length} problem(s):`);
  for (const f of failures) console.log("  ✗ " + f);
  process.exit(1);
}
console.log("\nstress test passed");

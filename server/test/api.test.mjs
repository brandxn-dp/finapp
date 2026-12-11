// End-to-end API tests: a real server on a throwaway database, exercised over
// HTTP the way the app uses it. Run with:  npm test -w server   (after a build)
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { client, monthsAgo, newHousehold, startServer } from "./harness.mjs";

let srv;
before(async () => {
  srv = await startServer();
});
after(async () => {
  await srv?.stop();
});

const sum = (xs, f) => xs.reduce((s, x) => s + f(x), 0);

describe("auth & isolation", () => {
  test("signed-out requests are refused", async () => {
    const anon = client(srv.base);
    assert.equal((await anon.call("GET", "/api/accounts")).status, 401);
    assert.equal((await anon.call("GET", "/api/auth/me")).status, 200);
  });

  test("first user is admin and claims the seed data; second user is isolated", async () => {
    const a = await newHousehold(srv.base, "alice@test.dev");
    assert.equal(a.me.is_admin, true);
    const acct = await a.c.post("/api/accounts", { name: "Alice Checking", type: "checking" });
    await a.c.post("/api/import", { account_id: acct.id, rows: [{ date: monthsAgo(0, 3), amount: "-12.00", payee: "Secret" }] });

    const b = await newHousehold(srv.base, "bob@test.dev");
    assert.equal(b.me.is_admin, false);
    assert.equal((await b.c.get("/api/accounts")).length, 0);
    assert.equal((await b.c.get("/api/transactions")).total, 0);
    assert.equal((await b.c.get("/api/categories")).length, 23, "fresh household gets default categories");
    // Can't touch Alice's rows by guessing ids
    assert.equal((await b.c.call("PATCH", `/api/accounts/${acct.id}`, { name: "x" })).status, 404);
    assert.equal((await b.c.call("POST", "/api/import", { account_id: acct.id, rows: [] })).status, 400);
    assert.equal((await b.c.call("GET", "/api/admin/overview")).status, 403);
  });

  test("duplicate email and short passwords are rejected", async () => {
    const c = client(srv.base);
    assert.equal((await c.call("POST", "/api/auth/register", { email: "alice@test.dev", password: "password123" })).status, 409);
    assert.equal((await c.call("POST", "/api/auth/register", { email: "new@test.dev", password: "short" })).status, 400);
    assert.equal((await c.call("POST", "/api/auth/register", { email: "not-an-email", password: "password123" })).status, 400);
  });

  test("invite shares a household; a used invite can't be reused", async () => {
    const owner = await newHousehold(srv.base, "owner@test.dev");
    const guest = await newHousehold(srv.base, "guest@test.dev");
    await owner.c.post("/api/accounts", { name: "Shared Checking" });
    const { token } = await owner.c.post(`/api/households/${owner.me.active_household_id}/invites`);
    const joined = await guest.c.post("/api/households/join", { token });
    assert.equal(joined.active_household_id, owner.me.active_household_id);
    assert.ok((await guest.c.get("/api/accounts")).some((a) => a.name === "Shared Checking"));
    assert.equal((await guest.c.call("POST", "/api/households/join", { token })).status, 410);
  });
});

describe("budgets", () => {
  test("line items roll up into the category total; flat edits don't fight them", async () => {
    const { c, cat } = await newHousehold(srv.base, "budget@test.dev");
    const transport = cat("Transportation");
    await c.post("/api/budgets/items", { category_id: transport, name: "Car", amount_cents: 50000 });
    const gas = await c.post("/api/budgets/items", { category_id: transport, name: "Gas", amount_cents: 10000 });
    let row = (await c.get("/api/budgets")).find((b) => b.category_id === transport);
    assert.equal(row.monthly_cents, 60000);
    assert.equal(row.items.length, 2);

    await c.put("/api/budgets", { items: [{ category_id: transport, monthly_cents: 1 }] });
    row = (await c.get("/api/budgets")).find((b) => b.category_id === transport);
    assert.equal(row.monthly_cents, 60000, "items stay the source of truth");

    await c.patch(`/api/budgets/items/${gas.id}`, { amount_cents: 15000 });
    row = (await c.get("/api/budgets")).find((b) => b.category_id === transport);
    assert.equal(row.monthly_cents, 65000);

    await c.del(`/api/budgets/${transport}`);
    assert.ok(!(await c.get("/api/budgets")).some((b) => b.category_id === transport));
  });

  test("a $0 budget is kept; negatives are clamped", async () => {
    const { c, cat } = await newHousehold(srv.base, "zero@test.dev");
    await c.put("/api/budgets", {
      items: [
        { category_id: cat("Dining Out"), monthly_cents: 0 },
        { category_id: cat("Shopping"), monthly_cents: -500 }
      ]
    });
    const rows = await c.get("/api/budgets");
    assert.equal(rows.find((b) => b.category_id === cat("Dining Out")).monthly_cents, 0);
    assert.equal(rows.find((b) => b.category_id === cat("Shopping")).monthly_cents, 0);
  });
});

describe("debt planner", () => {
  test("every budgeted category appears, even with no spending, and the list adds up to Budgeted", async () => {
    const { c, cat } = await newHousehold(srv.base, "debt@test.dev");
    const acct = await c.post("/api/accounts", { name: "Checking", type: "checking" });
    // Spending in only two categories…
    const imp = await c.post("/api/import", {
      account_id: acct.id,
      rows: [
        { date: monthsAgo(0, 2), amount: "-2100", payee: "Landlord" },
        { date: monthsAgo(0, 5), amount: "-80", payee: "Grocer" }
      ]
    });
    assert.equal(imp.imported, 2);
    const txns = (await c.get("/api/transactions")).rows;
    await c.post("/api/transactions/bulk-categorize", { ids: [txns.find((t) => t.payee === "Landlord").id], category_id: cat("Rent & Mortgage") });
    await c.post("/api/transactions/bulk-categorize", { ids: [txns.find((t) => t.payee === "Grocer").id], category_id: cat("Groceries") });
    // …but budgets on fourteen.
    const budgeted = ["Rent & Mortgage", "Groceries", "Utilities", "Transportation", "Insurance", "Healthcare", "Debt Payments",
      "Dining Out", "Entertainment", "Shopping", "Subscriptions", "Travel", "Personal Care", "Pets"];
    await c.put("/api/budgets", { items: budgeted.map((n, i) => ({ category_id: cat(n), monthly_cents: 1000 * (i + 1) })) });

    const plan = await c.get("/api/debts/plan");
    const ids = new Set(plan.cut_candidates.map((x) => x.category_id));
    for (const n of budgeted) assert.ok(ids.has(cat(n)), `${n} missing from the planner`);
    assert.equal(sum(plan.cut_candidates, (x) => x.budget_cents), plan.total_budget_cents);
    assert.deepEqual(plan.debt_category_ids, [cat("Debt Payments")]);
    assert.equal(plan.debt_budget_cents, 7000);
  });

  test("budgeted categories show up before any transactions exist", async () => {
    const { c, cat } = await newHousehold(srv.base, "empty-debt@test.dev");
    await c.put("/api/budgets", { items: [{ category_id: cat("Utilities"), monthly_cents: 12000 }] });
    const plan = await c.get("/api/debts/plan");
    assert.equal(plan.cut_candidates.length, 1);
    assert.equal(plan.total_budget_cents, 12000);
  });

  test("a debt linked to its account follows the account balance", async () => {
    const { c } = await newHousehold(srv.base, "linked@test.dev");
    const card = await c.post("/api/accounts", { name: "Visa", type: "credit", balance_cents: -250000 });
    const imp = await c.post("/api/debts/import-accounts");
    assert.deepEqual(imp.created, ["Visa"]);
    let [debt] = await c.get("/api/debts");
    assert.equal(debt.linked, true);
    assert.equal(debt.balance_cents, 250000);

    await c.patch(`/api/accounts/${card.id}`, { balance_cents: -180000 }); // a sync or manual edit
    [debt] = await c.get("/api/debts");
    assert.equal(debt.balance_cents, 180000, "debt balance follows the account");

    assert.deepEqual((await c.post("/api/debts/import-accounts")).created, [], "no duplicate on re-import");

    await c.patch(`/api/debts/${debt.id}`, { balance_cents: 99900 }); // typing a balance unlinks
    [debt] = await c.get("/api/debts");
    assert.equal(debt.linked, false);
    assert.equal(debt.balance_cents, 99900);

    await c.patch(`/api/debts/${debt.id}`, { account_id: card.id, apr: 19.9 }); // relink + edit APR
    [debt] = await c.get("/api/debts");
    assert.equal(debt.linked, true);
    assert.equal(debt.apr, 19.9);
    assert.equal(debt.balance_cents, 180000);
  });

  test("re-importing links a hand-made debt with the same name instead of duplicating it", async () => {
    const { c } = await newHousehold(srv.base, "relink@test.dev");
    await c.post("/api/debts", { name: "Car Loan", balance_cents: 1000000, apr: 6.5, min_payment_cents: 30000 });
    await c.post("/api/accounts", { name: "Car Loan", type: "loan", balance_cents: -950000 });
    const r = await c.post("/api/debts/import-accounts");
    assert.deepEqual(r.linked, ["Car Loan"]);
    const debts = await c.get("/api/debts");
    assert.equal(debts.length, 1);
    assert.equal(debts[0].balance_cents, 950000);
    assert.equal(debts[0].min_payment_cents, 30000, "your minimum payment is kept");
  });

  test("minimums only count debts with a balance; bad debt input is rejected", async () => {
    const { c } = await newHousehold(srv.base, "mins@test.dev");
    await c.post("/api/debts", { name: "A", balance_cents: 100000, apr: 20, min_payment_cents: 4000 });
    await c.post("/api/debts", { name: "Paid off", balance_cents: 0, apr: 20, min_payment_cents: 9999 });
    assert.equal((await c.get("/api/debts/plan")).min_payments_cents, 4000);
    assert.equal((await c.call("POST", "/api/debts", { name: "x", balance_cents: -5, apr: 1, min_payment_cents: 0 })).status, 400);
    assert.equal((await c.call("POST", "/api/debts", { name: "x", balance_cents: 5, apr: 500, min_payment_cents: 0 })).status, 400);
  });

  test("simulation: extra money pays off sooner and avalanche never costs more interest", async () => {
    const { c } = await newHousehold(srv.base, "sim@test.dev");
    await c.post("/api/debts", { name: "Card", balance_cents: 500000, apr: 24.99, min_payment_cents: 15000 });
    await c.post("/api/debts", { name: "Loan", balance_cents: 200000, apr: 6, min_payment_cents: 8000 });
    const base = await c.post("/api/debts/simulate", { extra_cents: 0 });
    const more = await c.post("/api/debts/simulate", { extra_cents: 30000 });
    assert.ok(more.avalanche.months < base.avalanche.months);
    assert.ok(more.avalanche.total_interest_cents <= more.snowball.total_interest_cents);
    assert.equal((await c.post("/api/debts/simulate", { extra_cents: -100 })).extra_cents, 0);
  });
});

describe("future budget", () => {
  test("plan a future budget without touching the current one, and see it everywhere", async () => {
    const { c, cat } = await newHousehold(srv.base, "future@test.dev");
    const rent = cat("Rent & Mortgage");
    const debt = cat("Debt Payments");
    await c.put("/api/budgets", { items: [{ category_id: rent, monthly_cents: 200000 }, { category_id: debt, monthly_cents: 30000 }] });

    const copied = await c.post("/api/budgets/future/copy-current");
    assert.equal(copied.copied, 2);
    await c.put("/api/budgets/future", {
      items: [
        { category_id: rent, monthly_cents: 160000 }, // moving somewhere cheaper
        { category_id: cat("Childcare & Education"), monthly_cents: 50000 } // new expense, no current budget
      ]
    });
    await c.del(`/api/budgets/future/${debt}`); // debt paid off in the future

    const future = await c.get("/api/budgets/future");
    assert.equal(future.length, 2);
    assert.equal((await c.get("/api/budgets")).find((b) => b.category_id === rent).monthly_cents, 200000, "current untouched");

    const plan = await c.get("/api/debts/plan");
    assert.equal(plan.total_budget_cents, 230000);
    assert.equal(plan.future_total_cents, 210000);
    assert.equal(plan.future_debt_cents, 0);
    const childcare = plan.cut_candidates.find((x) => x.category_id === cat("Childcare & Education"));
    assert.ok(childcare, "future-only categories appear in the planner");
    assert.equal(childcare.future_cents, 50000);
    assert.equal(childcare.budget_cents, 0);
    assert.equal(sum(plan.cut_candidates, (x) => x.future_cents), plan.future_total_cents);
    assert.equal((await c.get("/api/insights/fire")).future_budget_cents, 210000);

    // Someone else can't write into this household's plan.
    const other = await newHousehold(srv.base, "future-other@test.dev");
    assert.equal((await other.c.put("/api/budgets/future", { items: [{ category_id: rent, monthly_cents: 1 }] })).saved, 0);

    await c.del("/api/budgets/future");
    assert.equal((await c.get("/api/budgets/future")).length, 0);
    assert.equal((await c.get("/api/budgets")).length, 2, "clearing the plan keeps the current budget");
  });
});

describe("one income everywhere", () => {
  test("take-home from the Income page drives Debt, FIRE and 50/30/20 alike", async () => {
    const { c, cat } = await newHousehold(srv.base, "income@test.dev");
    const acct = await c.post("/api/accounts", { name: "Checking", type: "checking" });
    const rows = [];
    for (let m = 1; m <= 3; m++) {
      rows.push({ date: monthsAgo(m, 1), amount: "3000", payee: "Payroll" });
      rows.push({ date: monthsAgo(m, 10), amount: "-1500", payee: "Landlord" });
    }
    await c.post("/api/import", { account_id: acct.id, rows });
    const pay = (await c.get("/api/transactions?flow=in")).rows.map((t) => t.id);
    await c.post("/api/transactions/bulk-categorize", { ids: pay, category_id: cat("Salary") });

    assert.equal((await c.get("/api/debts/plan")).avg_income_cents, 300000);

    await c.put("/api/income", { profile: { filing: "single", state: "NJ", jobs: [] }, net_monthly_cents: 412345, gross_monthly_cents: 520000 });
    const plan = await c.get("/api/debts/plan");
    const fire = await c.get("/api/insights/fire");
    const ov = await c.get("/api/insights/overview");
    assert.equal(plan.avg_income_cents, 412345);
    assert.equal(fire.avg_income_cents, 412345);
    assert.equal(fire.income_source, "take-home");
    assert.equal(ov.fifty_thirty_twenty.avg_income_cents, 412345);

    await c.del("/api/income");
    assert.equal((await c.get("/api/debts/plan")).avg_income_cents, 300000, "clearing it falls back to deposits");
  });

  test("FIRE reports budgets and nest-egg balances by account type", async () => {
    const { c, cat } = await newHousehold(srv.base, "fire@test.dev");
    await c.post("/api/accounts", { name: "401k", type: "retirement", balance_cents: 9000000 });
    await c.post("/api/accounts", { name: "Brokerage", type: "investment", balance_cents: 6000000 });
    await c.put("/api/budgets", { items: [{ category_id: cat("Groceries"), monthly_cents: 40000 }] });
    const f = await c.get("/api/insights/fire");
    assert.equal(f.total_budget_cents, 40000);
    assert.equal(f.balances.retirement, 9000000);
    assert.equal(f.balances.investment, 6000000);
    assert.equal(f.data_ok, true, "budgets alone are enough to plan with");
  });
});

describe("transactions", () => {
  test("CSV import skips duplicates, bad rows, and re-imports", async () => {
    const { c } = await newHousehold(srv.base, "csv@test.dev");
    const acct = await c.post("/api/accounts", { name: "Checking" });
    const rows = [
      { date: "2026-03-01", amount: "-10.00", payee: "Cafe" },
      { date: "2026-03-01", amount: "-10.00", payee: "Cafe" },
      { date: "03/02/2026", amount: "($5.25)", payee: "Paren style" },
      { date: "garbage", amount: "-1", payee: "Bad date" },
      { date: "2026-03-03", amount: "abc", payee: "Bad amount" }
    ];
    const first = await c.post("/api/import", { account_id: acct.id, rows });
    assert.deepEqual([first.imported, first.duplicates, first.invalid], [2, 1, 2]);
    const again = await c.post("/api/import", { account_id: acct.id, rows });
    assert.equal(again.imported, 0);
    const paren = (await c.get("/api/transactions?q=paren")).rows[0];
    assert.equal(paren.amount_cents, -525);
  });

  test("filters, multi-category, sorting and paging agree with each other", async () => {
    const { c, cat } = await newHousehold(srv.base, "filters@test.dev");
    const acct = await c.post("/api/accounts", { name: "Checking" });
    const rows = [];
    for (let i = 0; i < 30; i++) rows.push({ date: `2026-0${1 + (i % 3)}-${String(1 + i).padStart(2, "0").slice(-2)}`, amount: String(-(i + 1)), payee: `Shop ${i}` });
    await c.post("/api/import", { account_id: acct.id, rows });
    const all = (await c.get("/api/transactions?limit=500")).rows;
    assert.equal(all.length, 30);
    const half = all.slice(0, 15).map((t) => t.id);
    await c.post("/api/transactions/bulk-categorize", { ids: half, category_id: cat("Groceries") });
    await c.post("/api/transactions/bulk-categorize", { ids: all.slice(15, 20).map((t) => t.id), category_id: cat("Dining Out") });

    const both = await c.get(`/api/transactions?category_ids=${cat("Groceries")},${cat("Dining Out")}`);
    assert.equal(both.total, 20);
    const notGroceries = await c.get(`/api/transactions?exclude_category_ids=${cat("Groceries")}`);
    assert.equal(notGroceries.total, 15);
    const range = await c.get("/api/transactions?min_cents=500&max_cents=1000");
    assert.ok(range.rows.every((t) => Math.abs(t.amount_cents) >= 500 && Math.abs(t.amount_cents) <= 1000));
    assert.equal(range.total, 6);
    const byAmt = (await c.get("/api/transactions?sort=amount&dir=asc&limit=500")).rows.map((t) => t.amount_cents);
    assert.deepEqual(byAmt, [...byAmt].sort((a, b) => a - b));
    const p1 = await c.get("/api/transactions?limit=10&offset=0");
    const p2 = await c.get("/api/transactions?limit=10&offset=10");
    assert.equal(new Set([...p1.rows, ...p2.rows].map((t) => t.id)).size, 20, "pages don't overlap");
    assert.equal((await c.get("/api/transactions?category_ids=")).total, 30, "empty filter means no filter");
  });

  test("delete → trash → restore round-trips, and deletes survive re-import", async () => {
    const { c } = await newHousehold(srv.base, "trash@test.dev");
    const acct = await c.post("/api/accounts", { name: "Checking" });
    const rows = [{ date: "2026-04-01", amount: "-42.00", payee: "Oops" }];
    await c.post("/api/import", { account_id: acct.id, rows });
    const [t] = (await c.get("/api/transactions")).rows;
    await c.del(`/api/transactions/${t.id}`);
    assert.equal((await c.post("/api/import", { account_id: acct.id, rows })).imported, 0, "tombstone blocks re-import");
    const [trashed] = await c.get("/api/trash");
    await c.post(`/api/trash/${trashed.id}/restore`);
    assert.equal((await c.get("/api/transactions")).total, 1);
  });

  test("move, merge and account trash/restore keep every transaction", async () => {
    const { c } = await newHousehold(srv.base, "merge@test.dev");
    const a = await c.post("/api/accounts", { name: "Old", balance_cents: 1000 });
    const b = await c.post("/api/accounts", { name: "New", balance_cents: 500 });
    await c.post("/api/import", { account_id: a.id, rows: [1, 2, 3].map((i) => ({ date: `2026-05-0${i}`, amount: `-${i}`, payee: `P${i}` })) });
    const [first] = (await c.get(`/api/transactions?account_id=${a.id}`)).rows;
    assert.equal((await c.post("/api/transactions/move-account", { ids: [first.id], account_id: b.id })).moved, 1);
    assert.equal((await c.post(`/api/accounts/${a.id}/merge`, { into: b.id })).moved, 2);
    const accts = await c.get("/api/accounts");
    assert.equal(accts.length, 1);
    assert.equal(accts[0].txn_count, 3);
    assert.equal(accts[0].balance_cents, 1500, "balances fold together");

    await c.del(`/api/accounts/${b.id}`);
    assert.equal((await c.get("/api/transactions")).total, 0);
    const [gone] = await c.get("/api/trash/accounts");
    assert.equal((await c.post(`/api/trash/accounts/${gone.id}/restore`)).restored, 3);
  });

  test("duplicate finder catches a CSV/bank overlap but not legit repeats", async () => {
    const { c } = await newHousehold(srv.base, "dupes@test.dev");
    const a = await c.post("/api/accounts", { name: "Checking" });
    await c.post("/api/import", {
      account_id: a.id,
      rows: [
        { date: "2026-06-01", amount: "-19.99", payee: "NETFLIX.COM" },
        { date: "2026-06-02", amount: "-19.99", payee: "Netflix" },
        { date: "2026-06-10", amount: "-5.00", payee: "Coffee" }
      ]
    });
    const { groups } = await c.get("/api/transactions/duplicates");
    assert.equal(groups.length, 1);
    assert.equal(groups[0].length, 2);
  });

  test("rules categorize matching payees", async () => {
    const { c, cat } = await newHousehold(srv.base, "rules@test.dev");
    const a = await c.post("/api/accounts", { name: "Checking" });
    await c.post("/api/import", { account_id: a.id, rows: [{ date: "2026-06-01", amount: "-60", payee: "SHELL OIL 123" }] });
    const r = await c.post("/api/rules", { pattern: "shell", category_id: cat("Transportation") });
    assert.equal(r.applied, 1);
    assert.equal((await c.get("/api/transactions")).rows[0].category_id, cat("Transportation"));
  });
});

describe("insights", () => {
  test("monthly totals agree across the dashboard, category breakdown and credit toggle", async () => {
    const { c, cat } = await newHousehold(srv.base, "insights@test.dev");
    const chk = await c.post("/api/accounts", { name: "Checking", type: "checking" });
    const card = await c.post("/api/accounts", { name: "Card", type: "credit" });
    const month = monthsAgo(0, 1).slice(0, 7);
    await c.post("/api/import", {
      account_id: chk.id,
      rows: [
        { date: `${month}-02`, amount: "-100", payee: "Grocer" },
        { date: `${month}-03`, amount: "-50", payee: "Transfer to savings" },
        { date: `${month}-04`, amount: "-25", payee: "Mystery" }
      ]
    });
    await c.post("/api/import", { account_id: card.id, rows: [{ date: `${month}-05`, amount: "-70", payee: "Card shop" }] });
    const txns = (await c.get("/api/transactions?limit=50")).rows;
    await c.post("/api/transactions/bulk-categorize", { ids: [txns.find((t) => t.payee === "Grocer").id], category_id: cat("Groceries") });
    await c.post("/api/transactions/bulk-categorize", { ids: [txns.find((t) => t.payee.startsWith("Transfer")).id], category_id: cat("Transfers") });

    const check = async (expected) => {
      const ov = await c.get("/api/insights/overview");
      const cf = ov.cashflow.find((m) => m.month === month);
      const sp = await c.get(`/api/insights/spending?month=${month}`);
      assert.equal(cf.expense_cents, expected, "transfers excluded, uncategorized included");
      assert.equal(sum(sp.spending, (s) => s.total_cents), cf.expense_cents, "breakdown adds up to the total");
    };
    await check(12500);
    await c.put("/api/settings", { include_credit: true });
    await check(19500);
  });

  test("recurring detection finds a monthly bill and respects 'not a bill'", async () => {
    const { c } = await newHousehold(srv.base, "recurring@test.dev");
    const a = await c.post("/api/accounts", { name: "Checking", type: "checking" });
    const rows = [1, 2, 3, 4, 5].map((m) => ({ date: monthsAgo(m, 7), amount: "-15.49", payee: "Spotify" }));
    await c.post("/api/import", { account_id: a.id, rows });
    let rec = await c.get("/api/insights/recurring");
    const item = rec.items.find((i) => i.payee === "Spotify");
    assert.ok(item);
    assert.equal(item.cadence, "monthly");
    await c.put("/api/recurring/override", { payee_norm: item.payee_norm, ignored: true });
    rec = await c.get("/api/insights/recurring");
    assert.equal(rec.items.find((i) => i.payee === "Spotify").ignored, true);
    assert.equal(rec.monthly_total_cents, 0);
  });
});

describe("safety", () => {
  test("factory reset only wipes the current household", async () => {
    const x = await newHousehold(srv.base, "resetx@test.dev");
    const y = await newHousehold(srv.base, "resety@test.dev");
    await x.c.post("/api/accounts", { name: "X acct" });
    await y.c.post("/api/accounts", { name: "Y acct" });
    assert.equal((await x.c.call("POST", "/api/factory-reset", { confirm: "nope" })).status, 400);
    await x.c.post("/api/factory-reset", { confirm: "DELETE EVERYTHING" });
    assert.equal((await x.c.get("/api/accounts")).length, 0);
    assert.equal((await x.c.get("/api/categories")).length, 23, "defaults come back");
    assert.equal((await y.c.get("/api/accounts")).length, 1, "other households untouched");
  });

  test("malformed input gets a clean 4xx, never a crash", async () => {
    const { c } = await newHousehold(srv.base, "fuzz@test.dev");
    const probes = [
      ["PATCH", "/api/transactions/abc", { category_id: 1 }],
      ["PATCH", "/api/transactions/999999", { date: "not a date" }],
      ["POST", "/api/transactions/bulk-delete", { ids: "nope" }],
      ["POST", "/api/transactions/move-account", { ids: [1], account_id: "x" }],
      ["PUT", "/api/budgets", { items: "nope" }],
      ["POST", "/api/budgets/items", { category_id: 999999 }],
      ["POST", "/api/import", { account_id: 999999, rows: [] }],
      ["POST", "/api/accounts", {}],
      ["POST", "/api/rules", { pattern: "" }],
      ["PUT", "/api/income", { profile: "string" }],
      ["POST", "/api/households/join", { token: "bogus" }]
    ];
    for (const [m, u, b] of probes) {
      const r = await c.call(m, u, b);
      assert.ok(r.status >= 400 && r.status < 500, `${m} ${u} → ${r.status}`);
    }
    // And the server is still alive.
    assert.equal((await c.call("GET", "/api/accounts")).status, 200);
  });

  test("login lockout after repeated failures", async () => {
    const c = client(srv.base);
    let last;
    for (let i = 0; i < 9; i++) last = await c.call("POST", "/api/auth/login", { email: "alice@test.dev", password: "wrong" });
    assert.equal(last.status, 429);
  });
});

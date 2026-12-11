// Unit tests for the pure money math the UI relies on: the paycheck tax engine
// and the Debt Planner. Run with:  npm test -w web
import { test } from "node:test";
import assert from "node:assert/strict";
import { computeTakeHome, retirementContributionsAnnualCents, type IncomeProfile, type Job } from "../src/lib/tax.ts";
import { computeDebtPlan, type PlanNumbers } from "../src/lib/debtPlan.ts";

// A job paying exactly `gross` per year ($30/hr, hours tuned to hit the number).
const job = (gross: number, benefits: Job["benefits"] = []): Job => ({
  id: "j",
  name: "j",
  payType: "hourly",
  hourlyCents: 3000,
  hoursPerWeek: gross / (30 * 52),
  annualSalaryCents: 0,
  payFreq: "biweekly",
  benefits
});
const profile = (p: Partial<IncomeProfile> & { jobs: Job[] }): IncomeProfile => ({ filing: "single", state: "NJ", ...p });
const dollars = (c: number) => Math.round(c / 100);

// ---------------- tax engine (tax year 2025) ----------------

test("NJ single $60k matches hand calculation", () => {
  const t = computeTakeHome(profile({ jobs: [job(60000)] }));
  assert.equal(dollars(t.grossAnnualCents), 60000);
  assert.equal(dollars(t.federalCents), 5162); // 1,192.50 + 12% × 33,075
  assert.equal(dollars(t.socialSecurityCents), 3720);
  assert.equal(dollars(t.medicareCents), 870);
  assert.equal(dollars(t.stateCents), 1767);
  assert.equal(dollars(t.netAnnualCents), 48481);
});

test("IL single $60k: flat 4.95% after exemption", () => {
  const t = computeTakeHome(profile({ state: "IL", jobs: [job(60000)] }));
  assert.equal(dollars(t.stateCents), 2833); // (60,000 − 2,775) × 4.95%
  assert.equal(dollars(t.netAnnualCents), 47416);
});

test("NY and NYC single $60k", () => {
  const ny = computeTakeHome(profile({ state: "NY", jobs: [job(60000)] }));
  const nyc = computeTakeHome(profile({ state: "NYC", jobs: [job(60000)] }));
  assert.equal(dollars(ny.stateCents), 2695);
  assert.equal(dollars(nyc.stateCents), 4586); // NY state + NYC resident tax
  assert.ok(nyc.netAnnualCents < ny.netAnnualCents);
});

test("401(k) lowers income tax but not FICA; health insurance lowers both", () => {
  const t = computeTakeHome(
    profile({
      jobs: [
        job(80000, [
          { id: "a", name: "401k", amountCents: 50000, freq: "monthly", timing: "pre" },
          { id: "b", name: "health", amountCents: 20000, freq: "monthly", timing: "pre", ficaExempt: true }
        ])
      ]
    })
  );
  assert.equal(dollars(t.preTaxAnnualCents), 8400);
  assert.equal(dollars(t.socialSecurityCents), 4811); // 6.2% × (80,000 − 2,400 health)
  assert.equal(dollars(t.federalCents), 7366);
  assert.equal(dollars(t.stateCents), 2408);
  assert.equal(dollars(t.netAnnualCents), 55889);
});

test("salary job: gross is the annual salary regardless of hours", () => {
  const t = computeTakeHome(
    profile({
      jobs: [{ id: "s", name: "s", payType: "salary", hourlyCents: 9999, hoursPerWeek: 99, annualSalaryCents: 8000000, payFreq: "monthly", benefits: [] }]
    })
  );
  assert.equal(dollars(t.grossAnnualCents), 80000);
});

test("cash income is added to take-home untaxed", () => {
  const base = computeTakeHome(profile({ jobs: [job(60000)] }));
  const withCash = computeTakeHome(
    profile({ jobs: [job(60000)], cash: [{ id: "c", name: "tips", amountCents: 50000, freq: "monthly" }] })
  );
  assert.equal(withCash.totalTaxCents, base.totalTaxCents);
  assert.equal(withCash.netAnnualCents - base.netAnnualCents, 600000);
});

test("multiple jobs add up; Social Security caps at the wage base", () => {
  const t = computeTakeHome(profile({ jobs: [job(150000), { ...job(100000), id: "k" }] }));
  assert.equal(dollars(t.grossAnnualCents), 250000);
  assert.equal(dollars(t.socialSecurityCents), Math.round(176100 * 0.062));
  // 1.45% on all wages + 0.9% above $200k (single)
  assert.equal(dollars(t.medicareCents), Math.round(250000 * 0.0145 + 50000 * 0.009));
});

test("zero income produces zero tax and zero take-home", () => {
  const t = computeTakeHome(profile({ jobs: [job(0)] }));
  assert.equal(t.totalTaxCents, 0);
  assert.equal(t.netAnnualCents, 0);
  assert.equal(t.effectiveTaxRate, 0);
});

test("married filing jointly pays less federal tax than single at the same income", () => {
  const single = computeTakeHome(profile({ jobs: [job(120000)] }));
  const married = computeTakeHome(profile({ filing: "married", jobs: [job(120000)] }));
  assert.ok(married.federalCents < single.federalCents);
});

test("retirement contributions = pre-tax deductions that don't skip FICA", () => {
  const p = profile({
    jobs: [
      job(60000, [
        { id: "a", name: "401k", amountCents: 20000, freq: "biweekly", timing: "pre" },
        { id: "b", name: "health", amountCents: 10000, freq: "monthly", timing: "pre", ficaExempt: true },
        { id: "c", name: "roth", amountCents: 10000, freq: "monthly", timing: "post" }
      ])
    ]
  });
  assert.equal(retirementContributionsAnnualCents(p), 20000 * 26);
});

// ---------------- debt planner ----------------

const plan = (over: Partial<PlanNumbers> = {}): PlanNumbers => ({
  avg_income_cents: 401621,
  avg_spending_cents: 380000,
  total_budget_cents: 463154,
  min_payments_cents: 43666,
  debt_category_ids: [9],
  debt_budget_cents: 33666,
  debt_avg_cents: 30000,
  future_total_cents: 380000,
  future_debt_cents: 20000,
  cut_candidates: [
    { category_id: 3, avg_monthly_cents: 225000, budget_cents: 225000, future_cents: 180000 },
    { category_id: 9, avg_monthly_cents: 30000, budget_cents: 33666, future_cents: 20000 },
    { category_id: 11, avg_monthly_cents: 20000, budget_cents: 15000, future_cents: 0 }
  ],
  ...over
});
const choices = { basis: "budget" as const, debtSource: "budget" as const, cuts: {}, extraIncomeCents: 0 };

test("budget source: debt payments counted once (inside the budget total)", () => {
  const r = computeDebtPlan(plan(), choices);
  assert.equal(r.leftoverCents, 401621 - 463154);
  assert.equal(r.availableCents, -61533); // the screenshot's −$615.33, no extra subtraction
});

test("minimums source: swaps the Debt Payments budget for the debts' minimums", () => {
  const r = computeDebtPlan(plan(), { ...choices, debtSource: "minimums" });
  assert.equal(r.availableCents, -61533 + 33666 - 43666); // −$715.33
});

test("shortfall stays negative; the simulation still gets $0", () => {
  const r = computeDebtPlan(plan(), choices);
  assert.ok(r.availableCents < 0);
  assert.equal(r.totalExtraCents, 0);
});

test("cuts free money and close the gap", () => {
  const r = computeDebtPlan(plan(), { ...choices, cuts: { 3: 50 } }); // half of rent
  assert.equal(r.cutSavingsCents, 112500);
  assert.equal(r.availableCents, -61533 + 112500);
  assert.equal(r.totalExtraCents, r.availableCents);
});

test("the debt category can't be 'cut' once swapped for minimums", () => {
  const r = computeDebtPlan(plan(), { ...choices, debtSource: "minimums", cuts: { 9: 100 } });
  assert.equal(r.cutSavingsCents, 0);
});

test("cut percentages are clamped to 0–100", () => {
  const r = computeDebtPlan(plan(), { ...choices, cuts: { 11: 250, 3: -40 } });
  assert.equal(r.cutSavingsCents, 15000);
});

test("actual-spending basis uses actual spending and actual debt payments", () => {
  const r = computeDebtPlan(plan(), { ...choices, basis: "actual", debtSource: "minimums" });
  assert.equal(r.spendingCents, 380000);
  assert.equal(r.debtCategoryCents, 30000);
  assert.equal(r.availableCents, 401621 - 380000 + 30000 - 43666);
});

test("negative what-if income is ignored", () => {
  const r = computeDebtPlan(plan(), { ...choices, extraIncomeCents: -50000 });
  assert.equal(r.availableCents, -61533);
});

test("future budget basis runs the plan on the planned amounts", () => {
  const r = computeDebtPlan(plan(), { ...choices, basis: "future", cuts: { 3: 10 } });
  assert.equal(r.spendingCents, 380000);
  assert.equal(r.leftoverCents, 401621 - 380000);
  assert.equal(r.cutSavingsCents, 18000); // 10% of the FUTURE rent amount
  const m = computeDebtPlan(plan(), { ...choices, basis: "future", debtSource: "minimums" });
  assert.equal(m.debtCategoryCents, 20000);
  assert.equal(m.availableCents, 401621 - 380000 + 20000 - 43666);
});

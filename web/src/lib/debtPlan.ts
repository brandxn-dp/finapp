/**
 * The Debt Planner's money math, kept out of the page so it can be tested.
 * All amounts are integer cents per month.
 */

export interface PlanNumbers {
  avg_income_cents: number;
  avg_spending_cents: number;
  total_budget_cents: number;
  min_payments_cents: number;
  debt_category_ids: number[];
  debt_budget_cents: number;
  debt_avg_cents: number;
  cut_candidates: Array<{ category_id: number; avg_monthly_cents: number; budget_cents: number }>;
}

export interface PlanChoices {
  /** "budget": spending = your budgets. "realistic": spending = what you actually spent. */
  basis: "budget" | "realistic";
  /** Where debt payments are counted from — exactly one source. */
  debtSource: "budget" | "minimums";
  /** category_id → percent (0–100) trimmed from that category. */
  cuts: Record<number, number>;
  extraIncomeCents: number;
}

export interface PlanResult {
  spendingCents: number;
  leftoverCents: number;
  cutSavingsCents: number;
  debtCategoryCents: number;
  minPaymentsCents: number;
  /** Can be negative: the monthly shortfall still to close. */
  availableCents: number;
  /** What the payoff simulation uses as extra each month (never negative). */
  totalExtraCents: number;
}

export function computeDebtPlan(plan: PlanNumbers, c: PlanChoices): PlanResult {
  const budgetMode = c.basis === "budget";
  const useMinimums = c.debtSource === "minimums";
  const debtCats = new Set(plan.debt_category_ids);
  const basis = (x: { avg_monthly_cents: number; budget_cents: number }) =>
    budgetMode ? x.budget_cents : x.avg_monthly_cents;

  const spendingCents = budgetMode ? plan.total_budget_cents : plan.avg_spending_cents;
  const leftoverCents = plan.avg_income_cents - spendingCents;

  // The debt category can't also be "cut" once it's been swapped for minimums.
  const cutSavingsCents = plan.cut_candidates.reduce((s, x) => {
    if (useMinimums && debtCats.has(x.category_id)) return s;
    const pct = Math.min(100, Math.max(0, c.cuts[x.category_id] ?? 0));
    return s + Math.round((basis(x) * pct) / 100);
  }, 0);

  const debtCategoryCents = budgetMode ? plan.debt_budget_cents : plan.debt_avg_cents;
  const minPaymentsCents = plan.min_payments_cents;
  const extra = Math.max(0, Math.round(c.extraIncomeCents));

  const availableCents =
    leftoverCents + extra + cutSavingsCents + (useMinimums ? debtCategoryCents - minPaymentsCents : 0);

  return {
    spendingCents,
    leftoverCents,
    cutSavingsCents,
    debtCategoryCents,
    minPaymentsCents,
    availableCents,
    totalExtraCents: Math.max(0, availableCents)
  };
}

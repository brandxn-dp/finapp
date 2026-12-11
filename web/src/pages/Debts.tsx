import { useEffect, useMemo, useState } from "react";
import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis
} from "recharts";
import { api, useApi } from "../lib/api";
import type { Account, Debt, PayoffPlan, PayoffResult, Simulation, SpendBasis } from "../lib/api";
import { SPEND_BASIS_LABEL } from "../lib/api";
import { money, moneyCompact, monthName } from "../lib/format";
import { useChartColors } from "../lib/theme";
import { Button, Card, Empty, Icon, Input, Modal, PageHeader, Spinner, useToast } from "../components/ui";
import { ChartTooltip, LegendRow } from "../components/charts";
import { computeDebtPlan } from "../lib/debtPlan";

export default function Debts() {
  const { data: debts, refetch } = useApi<Debt[]>("/api/debts");
  const { data: plan, refetch: refetchPlan } = useApi<PayoffPlan>("/api/debts/plan");
  // Planner choices are remembered, so leaving the tab doesn't reset them.
  const saved = useMemo(() => {
    try {
      return JSON.parse(localStorage.getItem("finapp-debt-plan") || "{}") as {
        extraIncome?: string;
        cuts?: Record<number, number>;
        basis?: "realistic" | "actual" | "budget" | "future";
        debtSource?: "budget" | "minimums";
      };
    } catch {
      return {};
    }
  }, []);
  const [extraIncome, setExtraIncome] = useState(saved.extraIncome ?? "");
  /** category_id -> cut percentage (0–100) of that category's basis amount */
  const [cuts, setCuts] = useState<Map<number, number>>(
    () => new Map(Object.entries(saved.cuts ?? {}).map(([k, v]) => [Number(k), v]))
  );
  /** Which number the cut % applies to: realistic (actual avg spend) or the budget. */
  const [cutBasis, setCutBasis] = useState<SpendBasis>(
    saved.basis === "budget" || saved.basis === "future" ? saved.basis : "actual"
  );
  // Where debt payments are counted from — exactly one source, never both:
  //  "budget"   → your Debt Payments budget/spending (already inside the totals)
  //  "minimums" → the minimum payments on the debts you've entered below; the
  //               Debt Payments category is swapped out so it isn't counted twice.
  const [debtSource, setDebtSource] = useState<"budget" | "minimums">(
    saved.debtSource ?? (localStorage.getItem("finapp-debt-source") === "budget" ? "budget" : "minimums")
  );
  useEffect(() => {
    localStorage.setItem(
      "finapp-debt-plan",
      JSON.stringify({ extraIncome, cuts: Object.fromEntries(cuts), basis: cutBasis, debtSource })
    );
  }, [extraIncome, cuts, cutBasis, debtSource]);

  const [sim, setSim] = useState<Simulation | null>(null);
  const [baseline, setBaseline] = useState<Simulation | null>(null);
  const [simBusy, setSimBusy] = useState(false);
  const [editing, setEditing] = useState<Debt | "new" | null>(null);
  const { toast } = useToast();

  const basisCents = (c: { avg_monthly_cents: number; budget_cents: number; future_cents: number }) =>
    cutBasis === "budget" ? c.budget_cents : cutBasis === "future" ? c.future_cents : c.avg_monthly_cents;

  // Every budgeted category plus anything you actually spend on — editable in place.
  const shownCuts = useMemo(() => plan?.cut_candidates ?? [], [plan]);

  /** Change a category's current or future budget from the planner; the whole plan recomputes. */
  const editBudget = async (categoryId: number, cents: number) => {
    try {
      await api.put(cutBasis === "future" ? "/api/budgets/future" : "/api/budgets", {
        items: [{ category_id: categoryId, monthly_cents: cents }]
      });
      refetchPlan();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "bad");
    }
  };

  const extraIncomeCents = Math.max(0, Math.round(Number(extraIncome || 0) * 100));
  const {
    spendingCents,
    leftoverCents,
    cutSavingsCents,
    minPaymentsCents,
    debtCategoryCents: debtCatCents,
    availableCents,
    totalExtraCents
  } = computeDebtPlan(
    plan ?? {
      avg_income_cents: 0,
      avg_spending_cents: 0,
      total_budget_cents: 0,
      min_payments_cents: 0,
      debt_category_ids: [],
      debt_budget_cents: 0,
      debt_avg_cents: 0,
      future_total_cents: 0,
      future_debt_cents: 0,
      cut_candidates: []
    },
    { basis: cutBasis, debtSource, cuts: Object.fromEntries(cuts), extraIncomeCents }
  );

  // Baseline: minimum payments only — the "do nothing different" yardstick
  useEffect(() => {
    if (!debts || debts.length === 0) {
      setBaseline(null);
      return;
    }
    api.post<Simulation>("/api/debts/simulate", { extra_cents: 0 }).then(setBaseline).catch(() => {});
  }, [debts]);

  useEffect(() => {
    if (!debts || debts.length === 0) {
      setSim(null);
      return;
    }
    const t = setTimeout(async () => {
      setSimBusy(true);
      try {
        setSim(await api.post<Simulation>("/api/debts/simulate", { extra_cents: totalExtraCents }));
      } catch (e) {
        toast(e instanceof Error ? e.message : String(e), "bad");
      } finally {
        setSimBusy(false);
      }
    }, 350);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debts, totalExtraCents]);

  const totalDebt = (debts ?? []).reduce((s, d) => s + d.balance_cents, 0);

  const importFromAccounts = async () => {
    try {
      const r = await api.post<{ created: string[]; linked: string[]; skipped: number; note?: string }>(
        "/api/debts/import-accounts"
      );
      if (r.created.length === 0 && r.linked.length === 0) {
        toast("No new credit or loan accounts to import — they're already tracked here.", "info");
      } else {
        const parts = [
          r.created.length && `Imported ${r.created.join(", ")}.`,
          r.linked.length && `Linked ${r.linked.join(", ")} to their accounts — balances now update automatically.`,
          r.note
        ].filter(Boolean);
        toast(parts.join(" "), "good");
        refetch();
        refetchPlan();
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "bad");
    }
  };

  return (
    <div className="space-y-5">
      <PageHeader
        title="Debt Planner"
        sub="Your clearest path out of debt, computed from your actual finances."
        action={
          <div className="flex gap-2">
            <Button size="sm" variant="ghost" onClick={importFromAccounts} title="Create debts from credit-card and loan accounts">
              <Icon name="card" size={14} /> Import from accounts
            </Button>
            <Button size="sm" onClick={() => setEditing("new")}>
              <Icon name="plus" size={14} /> Add debt
            </Button>
          </div>
        }
      />

      {!debts || debts.length === 0 ? (
        <Card>
          <Empty
            icon="card"
            title="No debts tracked"
            sub="Add each credit card or loan by hand, or use “Import from accounts” to pull in your synced credit-card and loan balances automatically (then correct the estimated APRs)."
          />
        </Card>
      ) : (
        <>
          <PlanCard
            plan={plan}
            extraIncome={extraIncome}
            setExtraIncome={setExtraIncome}
            cuts={cuts}
            setCuts={setCuts}
            cutBasis={cutBasis}
            setCutBasis={setCutBasis}
            basisCents={basisCents}
            shownCuts={shownCuts}
            onBudgetEdit={editBudget}
            spendingCents={spendingCents}
            leftoverCents={leftoverCents}
            cutSavingsCents={cutSavingsCents}
            extraIncomeCents={extraIncomeCents}
            minPaymentsCents={minPaymentsCents}
            debtCatCents={debtCatCents}
            debtSource={debtSource}
            setDebtSource={setDebtSource}
            availableCents={availableCents}
            totalExtraCents={totalExtraCents}
            simBusy={simBusy}
          />

          {sim && <Verdict sim={sim} baseline={baseline} totalExtraCents={totalExtraCents} debts={debts} />}

          <Card title="Your debts" action={<span className="tnum text-xs text-ink3">{money(totalDebt)} total</span>}>
            <ul className="divide-y divide-line">
              {debts.map((d) => (
                <li key={d.id} className="flex items-center gap-3 py-2.5 first:pt-0 last:pb-0">
                  <div className="min-w-0 flex-1">
                    <div className="text-sm text-ink">{d.name}</div>
                    <div className="text-xs text-ink3">
                      {d.apr}% APR · min {money(d.min_payment_cents)}/mo
                      {d.linked && <span title="Balance updates from this account"> · follows {d.account_name}</span>}
                    </div>
                  </div>
                  <span className="tnum text-sm font-semibold text-ink">{money(d.balance_cents)}</span>
                  <button className="p-1 text-ink3 hover:text-ink" onClick={() => setEditing(d)} title="Edit">
                    <Icon name="sliders" size={14} />
                  </button>
                </li>
              ))}
            </ul>
          </Card>

          {sim && (
            <>
              <div className="grid gap-4 md:grid-cols-2">
                <StrategyCard
                  title="Snowball"
                  subtitle="Smallest balance first — quick wins keep you motivated"
                  r={sim.snowball}
                />
                <StrategyCard
                  title="Avalanche"
                  subtitle="Highest APR first — mathematically cheapest"
                  r={sim.avalanche}
                  highlight={
                    sim.snowball.total_interest_cents > sim.avalanche.total_interest_cents
                      ? `saves ${money(sim.snowball.total_interest_cents - sim.avalanche.total_interest_cents)} in interest vs snowball`
                      : "identical to snowball for your debts"
                  }
                />
              </div>
              <PayoffChart sim={sim} />
            </>
          )}
        </>
      )}

      {editing && (
        <DebtModal
          debt={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            refetch();
          }}
        />
      )}
    </div>
  );
}

// ---------------- The plan: where the extra money comes from ----------------

/** Inline editable "$X/mo budgeted" — click, type a number, Enter/blur saves. */
function BudgetAmountEditor({ cents, onSave }: { cents: number; onSave: (cents: number) => void }) {
  const [editing, setEditing] = useState(false);
  const [val, setVal] = useState("");

  const commit = () => {
    setEditing(false);
    const n = Number(val);
    if (val.trim() === "" || !Number.isFinite(n) || n < 0) return;
    const next = Math.round(n * 100);
    if (next !== cents) onSave(next);
  };

  if (!editing) {
    return (
      <button
        type="button"
        onClick={() => {
          setVal(cents > 0 ? (cents / 100).toFixed(cents % 100 === 0 ? 0 : 2) : "");
          setEditing(true);
        }}
        className="shrink-0 rounded border-b border-dashed border-ink3/50 text-xs text-ink3 hover:text-accent"
        title="Change this category's budget"
      >
        {cents > 0 ? `${money(cents)}/mo budgeted` : "set budget…"}
      </button>
    );
  }
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-xs text-ink3">
      $
      <input
        autoFocus
        type="number"
        min={0}
        step="1"
        value={val}
        onChange={(e) => setVal(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          if (e.key === "Escape") setEditing(false);
        }}
        className="field-skeu tnum w-20 rounded border border-line bg-surface px-1.5 py-0.5 text-xs text-ink outline-none focus:border-accent"
      />
      /mo
    </span>
  );
}

function PlanCard({
  plan,
  extraIncome,
  setExtraIncome,
  cuts,
  setCuts,
  cutBasis,
  setCutBasis,
  basisCents,
  shownCuts,
  onBudgetEdit,
  spendingCents,
  leftoverCents,
  cutSavingsCents,
  extraIncomeCents,
  minPaymentsCents,
  debtCatCents,
  debtSource,
  setDebtSource,
  availableCents,
  totalExtraCents,
  simBusy
}: {
  plan: PayoffPlan | null;
  extraIncome: string;
  setExtraIncome: (v: string) => void;
  cuts: Map<number, number>;
  setCuts: (m: Map<number, number>) => void;
  cutBasis: SpendBasis;
  setCutBasis: (b: SpendBasis) => void;
  basisCents: (c: { avg_monthly_cents: number; budget_cents: number; future_cents: number }) => number;
  shownCuts: PayoffPlan["cut_candidates"];
  onBudgetEdit: (categoryId: number, cents: number) => void;
  spendingCents: number;
  leftoverCents: number;
  cutSavingsCents: number;
  extraIncomeCents: number;
  minPaymentsCents: number;
  debtCatCents: number;
  debtSource: "budget" | "minimums";
  setDebtSource: (v: "budget" | "minimums") => void;
  availableCents: number;
  totalExtraCents: number;
  simBusy: boolean;
}) {
  if (!plan) {
    return (
      <Card title="Your payoff plan">
        <div className="flex justify-center py-8 text-ink3"><Spinner /></div>
      </Card>
    );
  }

  if (!plan.data_ok || plan.avg_income_cents === 0) {
    return (
      <Card title="Your payoff plan">
        <Empty
          icon="sparkle"
          title="The planner needs categorized data"
          sub="It reads your income (Salary / Other Income categories) and spending to work out how much you can throw at debt. Run Auto-categorize on the Transactions page first — then this becomes the smartest tab in the app."
        />
      </Card>
    );
  }

  const budgetMode = cutBasis !== "actual"; // current or future budget
  const hasBudgets =
    plan.cut_candidates.some((c) => c.budget_cents > 0 || c.future_cents > 0) ||
    plan.total_budget_cents > 0 ||
    plan.future_total_cents > 0;
  const budgetWord = cutBasis === "future" ? "future budget" : "budget";
  const leftoverTone = leftoverCents >= 0 ? "text-good" : "text-bad";
  const deficit = leftoverCents < 0;
  const setCut = (id: number, pct: number) => {
    const next = new Map(cuts);
    if (pct <= 0) next.delete(id);
    else next.set(id, pct);
    setCuts(next);
  };

  return (
    <Card title="Your payoff plan" action={simBusy ? <Spinner className="text-ink3" /> : undefined}>
      {/* The monthly picture — actual spending, or budgeted, per the toggle below */}
      <div className="grid grid-cols-3 gap-2 rounded-xl bg-surface2/60 p-3 text-center">
        <div>
          <div className="smallcaps text-[11px] text-ink3">Income / mo</div>
          <div className="tnum font-display text-lg font-semibold text-ink">{money(plan.avg_income_cents)}</div>
        </div>
        <div>
          <div className="smallcaps text-[11px] text-ink3">
            {cutBasis === "future" ? "Future budget / mo" : budgetMode ? "Budgeted / mo" : "Spending / mo"}
          </div>
          <div className="tnum font-display text-lg font-semibold text-ink">{money(spendingCents)}</div>
        </div>
        <div>
          <div className="smallcaps text-[11px] text-ink3">Left over / mo</div>
          <div className={`tnum font-display text-lg font-semibold ${leftoverTone}`}>{money(leftoverCents)}</div>
        </div>
      </div>
      <p className="mt-1.5 text-[11px] text-ink3">
        Income is your average over the last {plan.months_sampled} month{plan.months_sampled > 1 ? "s" : ""} (Salary/Other
        Income only; transfers invisible).{" "}
        {budgetMode
          ? `Spending here is the total of your ${budgetWord} — the plan below assumes you stick to it.`
          : "Spending is your actual recent average."}
        {deficit && " You're set to spend more than you earn — cuts and extra income first close that gap before any goes to debt."}
      </p>

      {/* Build the extra payment */}
      <div className="mt-4 border-t border-line pt-3">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <div className="smallcaps text-[12px] font-medium text-ink2">Find money to attack debt</div>
          {hasBudgets && (
            <div className="flex items-center gap-1 rounded-lg bg-surface2 p-0.5 text-xs">
              {(["actual", "budget", "future"] as const).map((v) => (
                <button
                  key={v}
                  className={`rounded-md px-2 py-0.5 ${cutBasis === v ? "bg-accent text-accent-fg" : "text-ink2"}`}
                  onClick={() => setCutBasis(v)}
                >
                  {SPEND_BASIS_LABEL[v]}
                </button>
              ))}
            </div>
          )}
        </div>

        {shownCuts.length > 0 ? (
          <div>
            <div className="mb-1.5 text-xs text-ink2">
              Drag to trim any category — including essentials like rent. 100% means cutting it entirely.
            </div>
            <div className="grid gap-x-6 gap-y-2.5 sm:grid-cols-2">
              {shownCuts.map((c) => {
                const pct = cuts.get(c.category_id) ?? 0;
                const base = basisCents(c);
                const cents = Math.round((base * pct) / 100);
                const usingBudget = budgetMode;
                return (
                  <div
                    key={c.category_id}
                    className={`rounded-lg border px-3 py-2 transition-colors ${
                      pct > 0 ? "border-accent/50 bg-accent/8" : "border-line"
                    }`}
                  >
                    <div className="flex items-baseline justify-between gap-2 text-sm">
                      <span className="flex min-w-0 items-baseline gap-1.5 truncate text-ink">
                        {c.icon} {c.name}
                        {usingBudget ? (
                          <BudgetAmountEditor
                            cents={cutBasis === "future" ? c.future_cents : c.budget_cents}
                            onSave={(v) => onBudgetEdit(c.category_id, v)}
                          />
                        ) : (
                          <span className="text-xs text-ink3">{money(base)}/mo now</span>
                        )}
                      </span>
                      <span className={`tnum shrink-0 text-xs font-medium ${pct > 0 ? "text-accent" : "text-ink3"}`}>
                        {pct > 0 ? `−${pct}% → +${money(cents)}/mo` : usingBudget && base === 0 ? "no budget set" : "keep as is"}
                      </span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={100}
                      step={5}
                      value={pct}
                      onChange={(e) => setCut(c.category_id, Number(e.target.value))}
                      className="mt-1.5 block h-1.5 w-full cursor-pointer"
                      aria-label={`Cut ${c.name} by ${pct} percent`}
                    />
                  </div>
                );
              })}
            </div>
            <p className="mt-1.5 text-[11px] text-ink3">
              {money(plan.recurring_wants_cents)}/mo of your spending is recurring subscriptions (the Savings page
              lists them) — often the easiest cuts.
            </p>
          </div>
        ) : budgetMode ? (
          <p className="text-xs text-ink3">
            No {budgetWord} set yet — switch to <span className="font-medium text-ink2">Current spending</span> above,
            or set one on the Budget tab to trim against it here.
          </p>
        ) : null}

        <div className="mt-3 flex flex-wrap items-center gap-2">
          <span className="text-sm text-ink2">What if I earned more? +</span>
          <span className="text-sm text-ink3">$</span>
          <Input
            value={extraIncome}
            onChange={(e) => setExtraIncome(e.target.value.replace(/[^0-9]/g, ""))}
            placeholder="0"
            className="w-24"
            inputMode="numeric"
          />
          <span className="text-xs text-ink3">/mo (raise, side income…)</span>
        </div>

        {/* Breakdown → total */}
        <div className="mt-3 space-y-1 rounded-xl bg-accent/10 px-3 py-2.5 text-sm">
          <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-ink2">Count debt payments from</span>
            <div className="flex gap-1 rounded-lg bg-surface2 p-0.5 text-xs">
              <button
                className={`rounded-md px-2 py-0.5 ${debtSource === "budget" ? "bg-accent text-accent-fg" : "text-ink2"}`}
                onClick={() => setDebtSource("budget")}
                title="Use your Debt Payments budget category"
              >
                {cutBasis === "future" ? "Future budget" : budgetMode ? "Budgeted" : "Actual"} {money(debtCatCents)}
              </button>
              <button
                className={`rounded-md px-2 py-0.5 ${debtSource === "minimums" ? "bg-accent text-accent-fg" : "text-ink2"}`}
                onClick={() => setDebtSource("minimums")}
                title="Use the minimum payments from the debts you entered"
              >
                Your debts' minimums {money(minPaymentsCents)}
              </button>
            </div>
          </div>
          <Row label={budgetMode ? `Leftover after ${budgetWord}` : "Current leftover"} cents={leftoverCents} tone={deficit ? "bad" : undefined} />
          {cutSavingsCents > 0 && <Row label="Freed by cuts" cents={cutSavingsCents} sign />}
          {extraIncomeCents > 0 && <Row label="Extra income" cents={extraIncomeCents} sign />}
          {debtSource === "minimums" && debtCatCents > 0 && (
            <Row label={`Swap out Debt Payments ${budgetMode ? budgetWord : "spending"}`} cents={debtCatCents} sign />
          )}
          {debtSource === "minimums" && minPaymentsCents > 0 && (
            <Row label="Minimum debt payments (from your debts)" cents={-minPaymentsCents} tone="bad" />
          )}
          <div className="mt-1 flex items-center justify-between border-t border-accent/20 pt-1.5 font-medium text-ink">
            <span>{availableCents < 0 ? "Still short each month" : "Total extra toward debt"}</span>
            <span className={`tnum font-display text-lg font-semibold ${availableCents < 0 ? "text-bad" : "text-accent"}`}>
              {money(availableCents)}/mo
            </span>
          </div>
          {availableCents < 0 && (
            <p className="text-[11px] text-bad">
              Cut or earn {money(-availableCents)}/mo more to break even — anything beyond that goes to paying debt
              down faster.
            </p>
          )}
        </div>
      </div>
    </Card>
  );
}

function Row({ label, cents, sign, tone }: { label: string; cents: number; sign?: boolean; tone?: "bad" }) {
  return (
    <div className="flex items-center justify-between text-ink2">
      <span>{label}</span>
      <span className={`tnum ${tone === "bad" ? "text-bad" : ""}`}>
        {sign ? "+" : ""}
        {money(cents)}
      </span>
    </div>
  );
}

/** The one-paragraph answer: what to do, and what it buys you. */
function Verdict({
  sim,
  baseline,
  totalExtraCents,
  debts
}: {
  sim: Simulation;
  baseline: Simulation | null;
  totalExtraCents: number;
  debts: Debt[];
}) {
  const useAvalanche = sim.avalanche.total_interest_cents <= sim.snowball.total_interest_cents;
  const best = useAvalanche ? sim.avalanche : sim.snowball;
  // The strategy's actual target: highest APR (avalanche) / smallest balance (snowball)
  const open = debts.filter((d) => d.balance_cents > 0);
  const target = [...open].sort((a, b) => (useAvalanche ? b.apr - a.apr : a.balance_cents - b.balance_cents))[0];
  const base = baseline?.avalanche;
  const monthsSooner = base ? base.months - best.months : 0;
  const interestSaved = base ? base.total_interest_cents - best.total_interest_cents : 0;

  return (
    <Card>
      <div className="flex items-start gap-3">
        <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-accent/15 text-accent">
          <Icon name="target" size={18} />
        </div>
        <div>
          <div className="font-display smallcaps text-[15px] font-semibold text-ink">The optimal path</div>
          {totalExtraCents === 0 ? (
            <p className="mt-1 text-sm leading-relaxed text-ink2">
              On minimum payments alone you'd be{" "}
              <strong className="text-ink">debt-free {monthName(best.debt_free_date)}</strong>, paying{" "}
              <strong className="text-ink">{money(best.total_interest_cents)}</strong> in interest along the way.
              Every extra dollar you assemble above goes to{" "}
              <strong className="text-ink">{target?.name}</strong> ({target?.apr}% APR — your most expensive debt)
              and shortens that.
            </p>
          ) : (
            <p className="mt-1 text-sm leading-relaxed text-ink2">
              Pay the minimum on everything, and send{" "}
              <strong className="text-ink">{money(totalExtraCents)}/mo extra</strong> at{" "}
              <strong className="text-ink">{target?.name}</strong> first
              {useAvalanche ? ` (${target?.apr}% APR — the mathematically cheapest order)` : " (smallest balance — fastest first win)"}.
              When it's gone, roll its whole payment into the next debt. You'd be{" "}
              <strong className="text-ink">debt-free {monthName(best.debt_free_date)}</strong>
              {base && (monthsSooner > 0 || interestSaved > 0) ? (
                <>
                  {" "}— <strong className="text-good">{monthsSooner} months sooner</strong> and{" "}
                  <strong className="text-good">{money(Math.max(0, interestSaved))} less interest</strong> than minimum
                  payments alone
                </>
              ) : (
                <> paying {money(best.total_interest_cents)} in interest</>
              )}
              .
            </p>
          )}
        </div>
      </div>
    </Card>
  );
}

function StrategyCard({
  title,
  subtitle,
  r,
  highlight
}: {
  title: string;
  subtitle: string;
  r: PayoffResult;
  highlight?: string;
}) {
  const years = Math.floor(r.months / 12);
  const rem = r.months % 12;
  const dur = years > 0 ? `${years}y ${rem}m` : `${rem} months`;
  return (
    <Card title={title}>
      <p className="-mt-1 mb-3 text-xs text-ink3">{subtitle}</p>
      <div className="grid grid-cols-3 gap-2">
        <div>
          <div className="text-[11px] uppercase tracking-wider text-ink3">Debt-free</div>
          <div className="tnum font-display mt-0.5 text-lg font-semibold text-ink">{monthName(r.debt_free_date)}</div>
        </div>
        <div>
          <div className="text-[11px] uppercase tracking-wider text-ink3">Duration</div>
          <div className="tnum font-display mt-0.5 text-lg font-semibold text-ink">{dur}</div>
        </div>
        <div>
          <div className="text-[11px] uppercase tracking-wider text-ink3">Interest</div>
          <div className="tnum font-display mt-0.5 text-lg font-semibold text-ink">{money(r.total_interest_cents)}</div>
        </div>
      </div>
      {highlight && <div className="mt-3 rounded-lg bg-good/10 px-3 py-1.5 text-xs font-medium text-good">{highlight}</div>}
      <div className="mt-3 text-xs text-ink2">
        Payoff order:{" "}
        {r.payoff_order.map((p, i) => (
          <span key={p.id}>
            {i > 0 && " → "}
            <span className="font-medium text-ink">{p.name}</span> ({monthName(p.date)})
          </span>
        ))}
      </div>
    </Card>
  );
}

function PayoffChart({ sim }: { sim: Simulation }) {
  const c = useChartColors();
  const byMonth = new Map<number, { date: string; snowball?: number; avalanche?: number }>();
  for (const p of sim.snowball.timeline) {
    byMonth.set(p.month, { date: p.date, snowball: p.balance_cents });
  }
  for (const p of sim.avalanche.timeline) {
    const e = byMonth.get(p.month) ?? { date: p.date };
    e.avalanche = p.balance_cents;
    byMonth.set(p.month, e);
  }
  const data = [...byMonth.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);

  return (
    <Card
      title="Balance over time"
      action={
        <LegendRow
          items={[
            { label: "Snowball", color: c.s1 },
            { label: "Avalanche", color: c.s2 }
          ]}
        />
      }
    >
      <div className="h-64">
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={data} margin={{ top: 4, right: 8, bottom: 0, left: 4 }}>
            <CartesianGrid vertical={false} stroke={c.grid} />
            <XAxis
              dataKey="date"
              tickFormatter={monthName}
              tick={{ fill: c.muted, fontSize: 12 }}
              axisLine={{ stroke: c.axis }}
              tickLine={false}
              minTickGap={40}
            />
            <YAxis
              tickFormatter={(v: number) => moneyCompact(v)}
              tick={{ fill: c.muted, fontSize: 12 }}
              axisLine={false}
              tickLine={false}
              width={48}
            />
            <Tooltip content={<ChartTooltip labelFormatter={(l) => monthName(String(l))} />} />
            <Line type="monotone" dataKey="snowball" name="Snowball" stroke={c.s1} strokeWidth={2} dot={false} />
            <Line type="monotone" dataKey="avalanche" name="Avalanche" stroke={c.s2} strokeWidth={2} dot={false} />
          </LineChart>
        </ResponsiveContainer>
      </div>
    </Card>
  );
}

function DebtModal({
  debt,
  onClose,
  onSaved
}: {
  debt: Debt | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { toast } = useToast();
  const { data: accounts } = useApi<Account[]>("/api/accounts");
  const [name, setName] = useState(debt?.name ?? "");
  const [accountId, setAccountId] = useState<string>(debt?.account_id ? String(debt.account_id) : "");
  const [balance, setBalance] = useState(debt ? String(debt.balance_cents / 100) : "");
  const [apr, setApr] = useState(debt ? String(debt.apr) : "");
  const [minPay, setMinPay] = useState(debt ? String(debt.min_payment_cents / 100) : "");
  const [busy, setBusy] = useState(false);

  const save = async () => {
    setBusy(true);
    try {
      const linkedAcct = accounts?.find((a) => String(a.id) === accountId);
      const body = {
        name,
        account_id: linkedAcct ? linkedAcct.id : null,
        // A linked debt reads its balance from the account; only send a typed one.
        balance_cents: linkedAcct ? Math.abs(linkedAcct.balance_cents) : Math.round(Number(balance || 0) * 100),
        apr: Number(apr || 0),
        min_payment_cents: Math.round(Number(minPay || 0) * 100)
      };
      if (debt) await api.patch(`/api/debts/${debt.id}`, body);
      else await api.post("/api/debts", body);
      onSaved();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "bad");
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!debt) return;
    try {
      await api.del(`/api/debts/${debt.id}`);
      onSaved();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "bad");
    }
  };

  return (
    <Modal title={debt ? "Edit debt" : "Add debt"} onClose={onClose}>
      <div className="space-y-3">
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-ink2">Name</span>
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Chase Visa" className="w-full" />
        </label>
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-ink2">Balance comes from</span>
          <select
            value={accountId}
            onChange={(e) => setAccountId(e.target.value)}
            className="field-skeu h-9 w-full rounded-lg border border-line bg-surface px-2.5 text-sm text-ink"
          >
            <option value="">I'll type it in</option>
            {(accounts ?? [])
              .filter((a) => a.type === "credit" || a.type === "loan" || a.balance_cents < 0 || String(a.id) === accountId)
              .map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} ({money(Math.abs(a.balance_cents))})
                </option>
              ))}
          </select>
          <span className="mt-0.5 block text-[11px] text-ink3">
            Linked to an account, the balance updates on its own whenever the account does.
          </span>
        </label>
        <div className="grid grid-cols-3 gap-3">
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-ink2">Balance ($)</span>
            <Input
              value={accountId ? String(Math.abs(accounts?.find((a) => String(a.id) === accountId)?.balance_cents ?? 0) / 100) : balance}
              onChange={(e) => setBalance(e.target.value)}
              disabled={Boolean(accountId)}
              inputMode="decimal"
              className="w-full"
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-ink2">APR (%)</span>
            <Input value={apr} onChange={(e) => setApr(e.target.value)} inputMode="decimal" className="w-full" />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-ink2">Min payment ($)</span>
            <Input value={minPay} onChange={(e) => setMinPay(e.target.value)} inputMode="decimal" className="w-full" />
          </label>
        </div>
        <div className="flex justify-between pt-1">
          {debt ? (
            <Button variant="danger" onClick={remove}>
              <Icon name="trash" size={14} /> Delete
            </Button>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <Button variant="ghost" onClick={onClose}>Cancel</Button>
            <Button onClick={save} disabled={busy || !name.trim()}>
              {busy ? <Spinner /> : <Icon name="check" size={14} />} Save
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  );
}

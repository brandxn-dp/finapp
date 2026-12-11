import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api, useApi } from "../lib/api";
import type { BudgetItem, BudgetRow, BudgetSuggestion, Category, CategorySpend, Debt, FutureBudgetRow } from "../lib/api";
import { currentMonth, money, monthNameLong } from "../lib/format";
import { useChartColors } from "../lib/theme";
import { Button, Card, Empty, Icon, Input, Modal, PageHeader, Select, Spinner, useToast } from "../components/ui";

export default function Budget() {
  const month = currentMonth();
  const { data: budgets, refetch: refetchBudgets } = useApi<BudgetRow[]>("/api/budgets");
  const { data: categories, refetch: refetchCategories } = useApi<Category[]>("/api/categories");
  const { data: spend } = useApi<{ month: string; spending: CategorySpend[] }>(
    `/api/insights/spending?month=${month}`
  );
  const { data: sugg, refetch: refetchSugg, loading: loadingSugg } = useApi<{ suggestions: BudgetSuggestion[] }>(
    "/api/insights/budget-suggestions"
  );
  const { data: income } = useApi<{ net_monthly_cents: number; gross_monthly_cents: number }>("/api/income");
  // Your debts' minimum payments — the Debt Payments budget can copy this instead of retyping it.
  const { data: debts } = useApi<Debt[]>("/api/debts");
  const debtMinimums = (debts ?? []).filter((d) => d.balance_cents > 0).reduce((s, d) => s + d.min_payment_cents, 0);
  const [modal, setModal] = useState<"add" | BudgetRow | null>(null);
  const [view, setViewState] = useState<"current" | "future">(() =>
    localStorage.getItem("finapp-budget-view") === "future" ? "future" : "current"
  );
  const setView = (v: "current" | "future") => {
    localStorage.setItem("finapp-budget-view", v);
    setViewState(v);
  };
  const { toast } = useToast();

  const spentBy = new Map((spend?.spending ?? []).map((s) => [s.category_id, s.total_cents]));

  // Totals for the footer: what's budgeted, what's been spent against it, and how
  // far over budget you are across every category (only over-categories count).
  const rows = budgets ?? [];
  const totalBudgeted = rows.reduce((s, b) => s + b.monthly_cents, 0);
  const totalSpent = rows.reduce((s, b) => s + (spentBy.get(b.category_id) ?? 0), 0);
  const totalOver = rows.reduce((s, b) => s + Math.max(0, (spentBy.get(b.category_id) ?? 0) - b.monthly_cents), 0);

  const refreshAll = () => {
    refetchBudgets();
    refetchCategories();
    refetchSugg();
  };

  const save = async (categoryId: number, monthlyCents: number) => {
    try {
      await api.put("/api/budgets", { items: [{ category_id: categoryId, monthly_cents: monthlyCents }] });
      refreshAll();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "bad");
    }
  };

  const removeBudget = async (categoryId: number) => {
    try {
      await api.del(`/api/budgets/${categoryId}`);
      refreshAll();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "bad");
    }
  };

  const applyAll = async () => {
    const items = (sugg?.suggestions ?? []).map((s) => ({
      category_id: s.category_id,
      monthly_cents: s.suggested_cents
    }));
    if (items.length === 0) return;
    try {
      await api.put("/api/budgets", { items });
      toast(`Applied ${items.length} suggested budgets.`, "good");
      refreshAll();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "bad");
    }
  };

  const pending = (sugg?.suggestions ?? []).filter(
    (s) => s.current_budget_cents === null || s.current_budget_cents !== s.suggested_cents
  );

  return (
    <div className="space-y-5">
      <PageHeader
        title="Budget"
        sub={
          view === "future"
            ? "Plan a future budget and see what your numbers would look like under it"
            : `${monthNameLong(month)} — budgets learned from your actual spending patterns`
        }
        action={
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex gap-0.5 rounded-lg bg-surface2 p-0.5 text-xs">
              {(["current", "future"] as const).map((v) => (
                <button
                  key={v}
                  onClick={() => setView(v)}
                  className={`rounded-md px-2.5 py-1 ${view === v ? "bg-accent font-medium text-accent-fg" : "text-ink2 hover:bg-surface"}`}
                >
                  {v === "current" ? "Current budget" : "Future budget"}
                </button>
              ))}
            </div>
            {view === "current" && (
              <Button size="sm" onClick={() => setModal("add")}>
                <Icon name="plus" size={14} /> Add budget item
              </Button>
            )}
          </div>
        }
      />

      {view === "future" ? (
        <FutureBudgetPlanner
          budgets={budgets ?? []}
          categories={categories ?? []}
          spentBy={spentBy}
          netMonthly={income?.net_monthly_cents ?? 0}
        />
      ) : (
      <>
      <IncomeCard netMonthly={income?.net_monthly_cents ?? 0} budgeted={totalBudgeted} />

      <Card title="Monthly budgets">
        {!budgets || budgets.length === 0 ? (
          <Empty
            icon="target"
            title="No budgets set yet"
            sub="Accept the suggestions below, or add items by hand with the button above."
          />
        ) : (
          <ul className="space-y-4">
            {budgets.map((b) => (
              <BudgetLine
                key={b.category_id}
                row={b}
                spent={spentBy.get(b.category_id) ?? 0}
                onRemove={() => removeBudget(b.category_id)}
                onEdit={() => setModal(b)}
                onChanged={refreshAll}
                matchCents={/debt/i.test(b.name) && debtMinimums > 0 ? debtMinimums : undefined}
                onMatch={() => save(b.category_id, debtMinimums)}
              />
            ))}
          </ul>
        )}
        {budgets && budgets.length > 0 && (
          <div className="mt-4 flex flex-wrap items-center justify-between gap-x-6 gap-y-1 border-t border-line pt-3 text-sm">
            <span className="text-ink2">
              Total budgeted <span className="tnum font-semibold text-ink">{money(totalBudgeted)}</span>
              <span className="ml-1 text-xs text-ink3">/mo</span>
            </span>
            <span className="text-ink2">
              Spent so far <span className="tnum font-semibold text-ink">{money(totalSpent)}</span>
            </span>
            <span className={totalOver > 0 ? "font-medium text-bad" : "text-good"}>
              {totalOver > 0 ? (
                <>Over by <span className="tnum font-semibold">{money(totalOver)}</span> total</>
              ) : (
                <>Under budget everywhere</>
              )}
            </span>
          </div>
        )}
      </Card>

      <Card
        title="Suggested budgets"
        collapsible
        defaultOpen={false}
        summary={pending.length > 0 ? `${pending.length} to review` : "all caught up"}
        action={
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                refetchSugg();
                toast("Recalculated from your latest transactions.", "info");
              }}
            >
              <Icon name="refresh" size={14} /> Recalculate
            </Button>
            {pending.length > 1 && (
              <Button size="sm" variant="ghost" onClick={applyAll}>
                <Icon name="check" size={14} /> Apply all
              </Button>
            )}
          </div>
        }
      >
        {loadingSugg ? (
          <div className="flex justify-center py-8 text-ink3"><Spinner /></div>
        ) : pending.length === 0 ? (
          <Empty
            icon="check"
            title="You're all caught up"
            sub="Suggestions appear once there are at least two months of categorized history in a category. They're computed live from your transactions — Recalculate picks up anything new."
          />
        ) : (
          <ul className="divide-y divide-line">
            {pending.map((s) => (
              <li key={s.category_id} className="flex items-center gap-3 py-3 first:pt-0 last:pb-0">
                <span className="text-base">{s.icon}</span>
                <div className="min-w-0 flex-1">
                  <div className="text-sm text-ink">{s.name}</div>
                  <div className="text-xs text-ink3">
                    median {money(s.median_cents)} · avg {money(s.avg_cents)} over {s.months_with_data} months
                  </div>
                </div>
                <span className="tnum text-sm font-semibold text-ink">{money(s.suggested_cents)}/mo</span>
                <Button size="sm" variant="subtle" onClick={() => save(s.category_id, s.suggested_cents)}>
                  Apply
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Card>
      </>
      )}

      {modal && (
        <BudgetItemModal
          existing={modal === "add" ? null : modal}
          categories={categories ?? []}
          budgets={budgets ?? []}
          onClose={() => setModal(null)}
          onSaved={() => {
            setModal(null);
            refreshAll();
          }}
        />
      )}
    </div>
  );
}

/**
 * Income summary card — links to the full Income & take-home page. Shows the
 * take-home the budget is measured against and what's left to budget.
 */
function IncomeCard({ netMonthly, budgeted }: { netMonthly: number; budgeted: number }) {
  if (netMonthly <= 0) {
    return (
      <Link
        to="/income"
        className="card-skeu flex items-center justify-between gap-3 rounded-[14px] border border-accent/30 bg-accent-soft/40 px-5 py-4 outline outline-1 outline-line/50 outline-offset-[-5px] backdrop-blur-md transition-colors hover:bg-accent-soft/60"
      >
        <div className="flex items-center gap-3">
          <Icon name="wallet" size={20} className="shrink-0 text-accent" />
          <div>
            <div className="font-display smallcaps text-sm font-semibold text-ink">Set up your income</div>
            <div className="text-xs text-ink2">
              Enter your wage and we'll work out your real take-home after taxes — then budget against it.
            </div>
          </div>
        </div>
        <Icon name="chevronDown" size={18} className="shrink-0 -rotate-90 text-ink3" />
      </Link>
    );
  }
  const left = netMonthly - budgeted;
  return (
    <Card
      title="Income"
      action={
        <Link to="/income" className="text-xs font-medium text-accent hover:underline">
          Edit income & taxes →
        </Link>
      }
    >
      <div className="grid grid-cols-3 gap-3 text-center">
        <div>
          <div className="smallcaps text-[11px] text-ink3">Take-home</div>
          <div className="tnum font-display text-[22px] font-semibold text-ink">{money(netMonthly)}</div>
          <div className="text-[11px] text-ink3">per month</div>
        </div>
        <div>
          <div className="smallcaps text-[11px] text-ink3">Budgeted</div>
          <div className="tnum font-display text-[22px] font-semibold text-ink">{money(budgeted)}</div>
          <div className="text-[11px] text-ink3">per month</div>
        </div>
        <div>
          <div className="smallcaps text-[11px] text-ink3">{left >= 0 ? "Left to budget" : "Over income"}</div>
          <div className={`tnum font-display text-[22px] font-semibold ${left >= 0 ? "text-good" : "text-bad"}`}>{money(Math.abs(left))}</div>
          <div className="text-[11px] text-ink3">per month</div>
        </div>
      </div>
    </Card>
  );
}

function BudgetLine({
  row,
  spent,
  onRemove,
  onEdit,
  onChanged,
  matchCents,
  onMatch
}: {
  row: BudgetRow;
  spent: number;
  onRemove: () => void;
  onEdit: () => void;
  onChanged: () => void;
  /** A value already known elsewhere (e.g. your debts' minimum payments) this budget can copy. */
  matchCents?: number;
  onMatch?: () => void;
}) {
  const c = useChartColors();
  const { toast } = useToast();
  const hasItems = row.items.length > 0;
  // Folders start collapsed to keep the list compact; expand to see the breakdown.
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  // A $0 budget means "spend nothing here" — any spend is over.
  const zero = row.monthly_cents === 0;
  const pct = zero ? (spent > 0 ? 100 : 0) : Math.min(100, (spent / row.monthly_cents) * 100);
  const over = spent > row.monthly_cents;

  const err = (e: unknown) => toast(e instanceof Error ? e.message : String(e), "bad");

  const addItem = async (name: string, cents: number) => {
    try {
      await api.post("/api/budgets/items", { category_id: row.category_id, name, amount_cents: cents });
      setAdding(false);
      setOpen(true);
      onChanged();
    } catch (e) {
      err(e);
    }
  };

  return (
    <li>
      <div className="mb-1 flex items-baseline justify-between gap-2 text-sm">
        <span className="flex min-w-0 items-baseline gap-1 truncate text-ink">
          {hasItems && (
            <button
              className={`shrink-0 text-ink3 transition-transform hover:text-ink ${open ? "rotate-180" : ""}`}
              onClick={() => setOpen((o) => !o)}
              aria-label={open ? "Collapse items" : "Expand items"}
            >
              <Icon name="chevronDown" size={13} />
            </button>
          )}
          <Link
            to={`/transactions?category_id=${row.category_id}&month=${currentMonth()}`}
            className="truncate hover:text-accent hover:underline"
            title="See this month's transactions in this category"
          >
            <span className="mr-1.5">{row.icon}</span>
            {row.name}
          </Link>
          {hasItems && <span className="shrink-0 text-xs text-ink3">· {row.items.length} items</span>}
          {zero && !hasItems && <span className="ml-2 text-xs text-ink3">no-spend goal</span>}
          {over && (
            <span className="ml-2 inline-flex shrink-0 items-center gap-1 text-xs font-medium text-bad">
              <Icon name="alert" size={12} /> over by {money(spent - row.monthly_cents)}
            </span>
          )}
        </span>
        <span className="tnum flex shrink-0 items-center text-ink2">
          {money(spent)} <span className="mx-1 text-ink3">of</span> {money(row.monthly_cents)}
          <button
            className="ml-2 text-ink3 hover:text-accent"
            title="Add a line item"
            onClick={() => { setAdding(true); setOpen(true); }}
          >
            <Icon name="plus" size={13} />
          </button>
          {!hasItems && (
            <button className="ml-1.5 text-ink3 hover:text-ink" title="Edit name, emoji, or amount" onClick={onEdit}>
              <Icon name="sliders" size={12} />
            </button>
          )}
          <button className="ml-1.5 text-ink3 hover:text-bad" title="Remove budget" onClick={onRemove}>
            <Icon name="x" size={12} />
          </button>
        </span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-surface2">
        <div
          className="h-full rounded-full transition-[width]"
          style={{ width: `${pct}%`, background: over ? "var(--bad)" : c.bar }}
        />
      </div>
      {matchCents !== undefined && matchCents !== row.monthly_cents && !hasItems && (
        <button className="mt-1 text-xs text-accent hover:underline" onClick={onMatch}>
          Match your debts' minimum payments ({money(matchCents)}/mo)
        </button>
      )}

      {open && (hasItems || adding) && (
        <div className="mt-2 space-y-1.5 border-l-2 border-line pl-3">
          {row.items.map((it) => (
            <BudgetItemRow key={it.id} item={it} onChanged={onChanged} onError={err} />
          ))}
          {adding ? (
            <AddItemRow onAdd={addItem} onCancel={() => setAdding(false)} />
          ) : (
            <button
              className="flex items-center gap-1 text-xs text-ink3 hover:text-accent"
              onClick={() => setAdding(true)}
            >
              <Icon name="plus" size={12} /> Add item
            </button>
          )}
        </div>
      )}
    </li>
  );
}

/** One editable line item: name + amount save on blur; trash removes it. */
function BudgetItemRow({
  item,
  onChanged,
  onError
}: {
  item: BudgetItem;
  onChanged: () => void;
  onError: (e: unknown) => void;
}) {
  const [name, setName] = useState(item.name);
  const [amount, setAmount] = useState((item.amount_cents / 100).toFixed(item.amount_cents % 100 === 0 ? 0 : 2));

  const saveName = async () => {
    if (name === item.name) return;
    try {
      await api.patch(`/api/budgets/items/${item.id}`, { name });
      onChanged();
    } catch (e) {
      onError(e);
    }
  };
  const saveAmount = async () => {
    const cents = Math.round(Number(amount || 0) * 100);
    if (!Number.isFinite(cents) || cents === item.amount_cents) return;
    try {
      await api.patch(`/api/budgets/items/${item.id}`, { amount_cents: cents });
      onChanged();
    } catch (e) {
      onError(e);
    }
  };
  const remove = async () => {
    try {
      await api.del(`/api/budgets/items/${item.id}`);
      onChanged();
    } catch (e) {
      onError(e);
    }
  };

  return (
    <div className="flex items-center gap-2">
      <Input
        value={name}
        onChange={(e) => setName(e.target.value)}
        onBlur={saveName}
        onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
        placeholder="Item name"
        className="!h-7 min-w-0 flex-1 !text-xs"
      />
      <span className="text-xs text-ink3">$</span>
      <Input
        value={amount}
        onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ""))}
        onBlur={saveAmount}
        onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
        inputMode="decimal"
        className="tnum !h-7 w-20 !px-2 !text-xs"
      />
      <button className="shrink-0 text-ink3 hover:text-bad" title="Remove item" onClick={remove}>
        <Icon name="trash" size={13} />
      </button>
    </div>
  );
}

/** Inline "add item" form under a category folder. */
function AddItemRow({
  onAdd,
  onCancel
}: {
  onAdd: (name: string, cents: number) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState("");
  const [amount, setAmount] = useState("");

  const submit = () => {
    const cents = Math.round(Number(amount || 0) * 100);
    onAdd(name.trim(), Number.isFinite(cents) ? cents : 0);
    setName("");
    setAmount("");
  };

  return (
    <div className="flex items-center gap-2">
      <Input
        autoFocus
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && submit()}
        placeholder="e.g. Car payment"
        className="!h-7 min-w-0 flex-1 !text-xs"
      />
      <span className="text-xs text-ink3">$</span>
      <Input
        value={amount}
        onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ""))}
        onKeyDown={(e) => e.key === "Enter" && submit()}
        inputMode="decimal"
        placeholder="0"
        className="tnum !h-7 w-20 !px-2 !text-xs"
      />
      <button className="shrink-0 text-good hover:brightness-110" title="Add" onClick={submit}>
        <Icon name="check" size={14} />
      </button>
      <button className="shrink-0 text-ink3 hover:text-ink" title="Cancel" onClick={onCancel}>
        <Icon name="x" size={14} />
      </button>
    </div>
  );
}

/**
 * Add or edit a budget item. A budget item is a category + monthly amount, so
 * adding one can also mint a brand-new category with its own name and emoji.
 */
function BudgetItemModal({
  existing,
  categories,
  budgets,
  onClose,
  onSaved
}: {
  existing: BudgetRow | null;
  categories: Category[];
  budgets: BudgetRow[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const { toast } = useToast();
  const budgeted = new Set(budgets.map((b) => b.category_id));
  const available = categories.filter((c) => c.kind === "expense" && !budgeted.has(c.id));

  const [mode, setMode] = useState<"existing" | "new">(existing ? "existing" : available.length > 0 ? "existing" : "new");
  const [categoryId, setCategoryId] = useState<string>(existing ? String(existing.category_id) : available[0] ? String(available[0].id) : "");
  const [name, setName] = useState(existing?.name ?? "");
  const [icon, setIcon] = useState(existing?.icon ?? "🏷️");
  const [grp, setGrp] = useState(existing?.grp ?? "lifestyle");
  const [amount, setAmount] = useState(existing ? String(Math.round(existing.monthly_cents / 100)) : "");
  const [busy, setBusy] = useState(false);

  const save = async () => {
    const cents = Math.round(Number(amount || 0) * 100);
    if (!Number.isFinite(cents) || cents < 0) {
      toast("Enter a monthly amount of zero or more.", "bad");
      return;
    }
    setBusy(true);
    try {
      let catId: number;
      if (existing) {
        catId = existing.category_id;
        // Name/emoji edits apply to the underlying category
        if (name.trim() && (name.trim() !== existing.name || icon !== existing.icon)) {
          await api.patch(`/api/categories/${catId}`, { name: name.trim(), icon });
        }
      } else if (mode === "new") {
        if (!name.trim()) {
          toast("Give the new budget item a name.", "bad");
          setBusy(false);
          return;
        }
        const created = await api.post<Category>("/api/categories", {
          name: name.trim(),
          icon,
          grp,
          kind: "expense"
        });
        catId = created.id;
      } else {
        catId = Number(categoryId);
        if (!catId) {
          toast("Pick a category.", "bad");
          setBusy(false);
          return;
        }
      }
      await api.put("/api/budgets", { items: [{ category_id: catId, monthly_cents: cents }] });
      toast(existing ? "Budget updated." : "Budget item added.", "good");
      onSaved();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "bad");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={existing ? "Edit budget item" : "Add budget item"} onClose={onClose}>
      <div className="space-y-3">
        {!existing && (
          <div className="flex gap-2">
            <Button variant={mode === "existing" ? "subtle" : "ghost"} size="sm" onClick={() => setMode("existing")} disabled={available.length === 0}>
              Existing category
            </Button>
            <Button variant={mode === "new" ? "subtle" : "ghost"} size="sm" onClick={() => setMode("new")}>
              New category
            </Button>
          </div>
        )}

        {!existing && mode === "existing" ? (
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-ink2">Category</span>
            <Select value={categoryId} onChange={(e) => setCategoryId(e.target.value)} className="w-full">
              {available.map((c) => (
                <option key={c.id} value={c.id}>{c.icon} {c.name}</option>
              ))}
            </Select>
          </label>
        ) : (
          <div className="flex gap-3">
            <label className="block w-20">
              <span className="mb-1 block text-xs font-medium text-ink2">Emoji</span>
              <Input value={icon} onChange={(e) => setIcon(e.target.value)} className="w-full text-center" maxLength={4} />
            </label>
            <label className="block flex-1">
              <span className="mb-1 block text-xs font-medium text-ink2">Name</span>
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Coffee runs" className="w-full" />
            </label>
            {!existing && (
              <label className="block w-32">
                <span className="mb-1 block text-xs font-medium text-ink2">Group</span>
                <Select value={grp} onChange={(e) => setGrp(e.target.value)} className="w-full">
                  <option value="essential">Needs</option>
                  <option value="lifestyle">Wants</option>
                  <option value="savings">Savings</option>
                  <option value="other">Other</option>
                </Select>
              </label>
            )}
          </div>
        )}

        <label className="block">
          <span className="mb-1 block text-xs font-medium text-ink2">Monthly amount ($) — 0 sets a no-spend goal</span>
          <Input value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ""))} inputMode="decimal" className="w-40" placeholder="0" />
        </label>

        <div className="flex justify-end gap-2 pt-1">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button onClick={save} disabled={busy}>
            {busy ? <Spinner /> : <Icon name="check" size={14} />} Save
          </Button>
        </div>
      </div>
    </Modal>
  );
}

// ---------------- Future budget planner ----------------

/**
 * Side-by-side planner: your current budget next to a planned future one, per
 * category, with what each leaves of your take-home. The Debt planner and FIRE
 * can run on this plan by choosing "Future budget".
 */
function FutureBudgetPlanner({
  budgets,
  categories,
  spentBy,
  netMonthly
}: {
  budgets: BudgetRow[];
  categories: Category[];
  spentBy: Map<number | null, number>;
  netMonthly: number;
}) {
  const { toast } = useToast();
  const { data: future, refetch } = useApi<FutureBudgetRow[]>("/api/budgets/future");
  const [adding, setAdding] = useState("");

  const current = new Map(budgets.map((b) => [b.category_id, b.monthly_cents]));
  const planned = new Map((future ?? []).map((f) => [f.category_id, f.monthly_cents]));
  const expense = categories.filter((c) => c.kind === "expense");
  const [extra, setExtra] = useState<number[]>([]);
  const shown = expense
    .filter((c) => current.has(c.id) || planned.has(c.id) || extra.includes(c.id))
    .sort((a, b) => Math.max(current.get(b.id) ?? 0, planned.get(b.id) ?? 0) - Math.max(current.get(a.id) ?? 0, planned.get(a.id) ?? 0));
  const addable = expense.filter((c) => !shown.some((x) => x.id === c.id));

  const totalCurrent = budgets.reduce((s, b) => s + b.monthly_cents, 0);
  const totalFuture = (future ?? []).reduce((s, f) => s + f.monthly_cents, 0);
  const hasPlan = (future ?? []).length > 0;

  const err = (e: unknown) => toast(e instanceof Error ? e.message : String(e), "bad");
  const setFuture = async (categoryId: number, cents: number | null) => {
    try {
      if (cents === null) await api.del(`/api/budgets/future/${categoryId}`);
      else await api.put("/api/budgets/future", { items: [{ category_id: categoryId, monthly_cents: cents }] });
      refetch();
    } catch (e) {
      err(e);
    }
  };
  const copyCurrent = async () => {
    if (hasPlan && !window.confirm("Replace your future plan with a copy of your current budget?")) return;
    try {
      const r = await api.post<{ copied: number }>("/api/budgets/future/copy-current");
      toast(`Copied ${r.copied} budget lines — now adjust them to your plan.`, "good");
      refetch();
    } catch (e) {
      err(e);
    }
  };
  const clearPlan = async () => {
    if (!window.confirm("Clear your whole future budget plan?")) return;
    try {
      await api.del("/api/budgets/future");
      setExtra([]);
      refetch();
    } catch (e) {
      err(e);
    }
  };

  const leftNow = netMonthly - totalCurrent;
  const leftFuture = netMonthly - totalFuture;
  const delta = totalFuture - totalCurrent;

  return (
    <>
      <Card>
        <div className="grid gap-3 text-center sm:grid-cols-4">
          <Summary label="Take-home" value={money(netMonthly)} sub={netMonthly > 0 ? "per month" : "set it on the Income page"} />
          <Summary label="Current budget" value={money(totalCurrent)} sub={`${money(leftNow)} left`} tone={leftNow >= 0 ? "good" : "bad"} />
          <Summary label="Future budget" value={money(totalFuture)} sub={`${money(leftFuture)} left`} tone={leftFuture >= 0 ? "good" : "bad"} accent />
          <Summary
            label="Difference"
            value={`${delta > 0 ? "+" : ""}${money(delta)}`}
            sub={`${delta > 0 ? "+" : ""}${money(delta * 12)} a year`}
            tone={delta <= 0 ? "good" : "bad"}
          />
        </div>
        <p className="mt-3 text-xs text-ink3">
          Want to see what this plan does to your debt-free date or FIRE timeline? Choose <strong>Future budget</strong>{" "}
          on the <Link to="/debts" className="text-accent hover:underline">Debt Planner</Link> or{" "}
          <Link to="/fire" className="text-accent hover:underline">FIRE</Link> page.
        </p>
      </Card>

      <Card
        title="Plan it out"
        action={
          <div className="flex gap-2">
            <Button size="sm" variant="ghost" onClick={copyCurrent}>
              <Icon name="refresh" size={14} /> Start from current budget
            </Button>
            {hasPlan && (
              <Button size="sm" variant="danger" onClick={clearPlan}>
                Clear
              </Button>
            )}
          </div>
        }
      >
        {shown.length === 0 ? (
          <Empty
            icon="target"
            title="No future plan yet"
            sub="Start from your current budget and change what you expect to change — a move, a paid-off car, a raise in rent — or add categories one by one below."
          />
        ) : (
          <div className="-mx-2 overflow-x-auto">
            <table className="w-full min-w-[560px] text-sm">
              <thead>
                <tr className="border-b border-line text-left text-xs uppercase tracking-wider text-ink3">
                  <th className="px-2 py-2 font-medium">Category</th>
                  <th className="px-2 py-2 text-right font-medium">Spent this month</th>
                  <th className="px-2 py-2 text-right font-medium">Current</th>
                  <th className="px-2 py-2 text-right font-medium">Future</th>
                  <th className="px-2 py-2 text-right font-medium">Change</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {shown.map((c) => {
                  const cur = current.get(c.id) ?? 0;
                  const fut = planned.get(c.id);
                  const diff = (fut ?? 0) - cur;
                  return (
                    <tr key={c.id}>
                      <td className="px-2 py-2 text-ink">
                        <span className="mr-1.5">{c.icon}</span>
                        {c.name}
                      </td>
                      <td className="tnum px-2 py-2 text-right text-ink3">{money(spentBy.get(c.id) ?? 0)}</td>
                      <td className="tnum px-2 py-2 text-right text-ink2">{current.has(c.id) ? money(cur) : "—"}</td>
                      <td className="px-2 py-2 text-right">
                        <FutureAmount cents={fut ?? null} onSave={(v) => setFuture(c.id, v)} />
                      </td>
                      <td className={`tnum px-2 py-2 text-right ${diff > 0 ? "text-bad" : diff < 0 ? "text-good" : "text-ink3"}`}>
                        {fut === undefined ? "" : diff === 0 ? "same" : `${diff > 0 ? "+" : ""}${money(diff)}`}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr className="border-t border-line font-medium">
                  <td className="px-2 py-2 text-ink">Total</td>
                  <td />
                  <td className="tnum px-2 py-2 text-right text-ink">{money(totalCurrent)}</td>
                  <td className="tnum px-2 py-2 text-right text-accent">{money(totalFuture)}</td>
                  <td className={`tnum px-2 py-2 text-right ${delta > 0 ? "text-bad" : "text-good"}`}>
                    {delta === 0 ? "" : `${delta > 0 ? "+" : ""}${money(delta)}`}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
        {addable.length > 0 && (
          <div className="mt-3 flex items-center gap-2">
            <Select value={adding} onChange={(e) => setAdding(e.target.value)} className="!h-8 !text-xs">
              <option value="">Add a category to the plan…</option>
              {addable.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.icon} {c.name}
                </option>
              ))}
            </Select>
            <Button
              size="sm"
              variant="subtle"
              disabled={!adding}
              onClick={() => {
                setExtra((x) => [...x, Number(adding)]);
                setAdding("");
              }}
            >
              <Icon name="plus" size={14} /> Add
            </Button>
          </div>
        )}
        <p className="mt-2 text-[11px] text-ink3">
          Future amounts are saved as you type and never change your current budget. Clear a box to take that
          category out of the plan.
        </p>
      </Card>
    </>
  );
}

function Summary({
  label,
  value,
  sub,
  tone,
  accent
}: {
  label: string;
  value: string;
  sub?: string;
  tone?: "good" | "bad";
  accent?: boolean;
}) {
  return (
    <div className="rounded-lg border border-line bg-surface2/40 px-2 py-2">
      <div className="smallcaps text-[11px] text-ink3">{label}</div>
      <div className={`tnum font-display text-[20px] font-semibold ${accent ? "text-accent" : "text-ink"}`}>{value}</div>
      {sub && <div className={`text-[11px] ${tone === "good" ? "text-good" : tone === "bad" ? "text-bad" : "text-ink3"}`}>{sub}</div>}
    </div>
  );
}

/** Dollar box for a future amount: saves on blur/Enter; empty removes it from the plan. */
function FutureAmount({ cents, onSave }: { cents: number | null; onSave: (cents: number | null) => void }) {
  const fmt = (v: number | null) => (v === null ? "" : String(v / 100));
  const [text, setText] = useState(fmt(cents));
  useEffect(() => setText(fmt(cents)), [cents]);
  const commit = () => {
    const clean = text.trim();
    if (clean === "") {
      if (cents !== null) onSave(null);
      return;
    }
    const n = Math.max(0, Math.round((Number(clean) || 0) * 100));
    if (n !== cents) onSave(n);
  };
  return (
    <div className="relative ml-auto w-28">
      <span className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-xs text-ink3">$</span>
      <Input
        value={text}
        placeholder="—"
        inputMode="decimal"
        onChange={(e) => {
          let v = e.target.value.replace(/[^0-9.]/g, "");
          const dot = v.indexOf(".");
          if (dot !== -1) v = v.slice(0, dot + 1) + v.slice(dot + 1).replace(/\./g, "");
          setText(v);
        }}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
        className="tnum !h-8 w-full pl-5 text-right !text-xs"
      />
    </div>
  );
}

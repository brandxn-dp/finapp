import type { FastifyInstance } from "fastify";
import { db } from "../db.js";
import { householdDebts, simulatePayoff } from "../services/debts.js";
import { payoffAssessment } from "../services/insights.js";

const nonNeg = (v: unknown) => Number.isFinite(v) && (v as number) >= 0;

export function registerDebtRoutes(app: FastifyInstance): void {
  app.get("/api/debts", async (req) => householdDebts(req.householdId!));

  /** The financial picture behind the payoff planner: leftover money + realistic cuts. */
  app.get("/api/debts/plan", async (req) => payoffAssessment(req.householdId!));

  /** Accounts a debt can follow (credit/loan, or any account carrying a negative balance). */
  const debtAccount = (hid: number, accountId: number) =>
    db
      .prepare(
        `SELECT id, name, balance_cents FROM accounts
         WHERE id = ? AND household_id = ? AND archived = 0`
      )
      .get(accountId, hid) as { id: number; name: string; balance_cents: number } | undefined;

  const one = (hid: number, id: number) => householdDebts(hid).find((d) => d.id === id);

  app.post("/api/debts", async (req, reply) => {
    const hid = req.householdId!;
    const b = req.body as {
      name?: string;
      balance_cents?: number;
      apr?: number;
      min_payment_cents?: number;
      account_id?: number | null;
    };
    if (!b?.name?.trim() || !nonNeg(b.balance_cents) || !Number.isFinite(b.apr) || !nonNeg(b.min_payment_cents)) {
      return reply.code(400).send({ error: "name, balance_cents (≥0), apr and min_payment_cents (≥0) are required." });
    }
    if (b.apr! < 0 || b.apr! > 200) return reply.code(400).send({ error: "APR must be between 0 and 200." });
    let accountId: number | null = null;
    if (b.account_id != null) {
      if (!debtAccount(hid, Number(b.account_id))) return reply.code(400).send({ error: "Unknown account." });
      accountId = Number(b.account_id);
    }
    const info = db
      .prepare(
        "INSERT INTO debts (name, balance_cents, apr, min_payment_cents, household_id, account_id) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .run(b.name.trim().slice(0, 120), Math.round(b.balance_cents!), b.apr, Math.round(b.min_payment_cents!), hid, accountId);
    return one(hid, Number(info.lastInsertRowid));
  });

  app.patch("/api/debts/:id", async (req, reply) => {
    const hid = req.householdId!;
    const id = Number((req.params as { id: string }).id);
    const b = req.body as {
      name?: string;
      balance_cents?: number;
      apr?: number;
      min_payment_cents?: number;
      account_id?: number | null;
    };
    if (!db.prepare("SELECT 1 FROM debts WHERE id = ? AND household_id = ?").get(id, hid)) {
      return reply.code(404).send({ error: "Debt not found." });
    }
    if (b.balance_cents !== undefined && !nonNeg(b.balance_cents)) return reply.code(400).send({ error: "Balance can't be negative." });
    if (b.min_payment_cents !== undefined && !nonNeg(b.min_payment_cents)) return reply.code(400).send({ error: "Minimum payment can't be negative." });
    if (b.apr !== undefined && (!Number.isFinite(b.apr) || b.apr < 0 || b.apr > 200)) {
      return reply.code(400).send({ error: "APR must be between 0 and 200." });
    }
    // Linking: an explicit account_id links (or null unlinks). Typing a balance
    // by hand on a linked debt also unlinks it — your number wins.
    let accountChange: { set: boolean; value: number | null } = { set: false, value: null };
    if (b.account_id !== undefined) {
      if (b.account_id !== null && !debtAccount(hid, Number(b.account_id))) {
        return reply.code(400).send({ error: "Unknown account." });
      }
      accountChange = { set: true, value: b.account_id === null ? null : Number(b.account_id) };
    } else if (b.balance_cents !== undefined) {
      accountChange = { set: true, value: null };
    }
    db.prepare(
      `UPDATE debts SET name = COALESCE(?, name), balance_cents = COALESCE(?, balance_cents),
        apr = COALESCE(?, apr), min_payment_cents = COALESCE(?, min_payment_cents)
        ${accountChange.set ? ", account_id = ?" : ""}
       WHERE id = ?`
    ).run(
      b.name?.trim() ? b.name.trim().slice(0, 120) : null,
      b.balance_cents !== undefined ? Math.round(b.balance_cents) : null,
      b.apr !== undefined ? b.apr : null,
      b.min_payment_cents !== undefined ? Math.round(b.min_payment_cents) : null,
      ...(accountChange.set ? [accountChange.value] : []),
      id
    );
    return one(hid, id);
  });

  app.delete("/api/debts/:id", async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const info = db.prepare("DELETE FROM debts WHERE id = ? AND household_id = ?").run(id, req.householdId!);
    if (info.changes === 0) return reply.code(404).send({ error: "Debt not found." });
    return { ok: true };
  });

  /**
   * Seed the debt planner from account data: credit/loan accounts (or any
   * account carrying a negative balance) become debts that stay linked to their
   * account, so the balance keeps itself current. A debt that already exists
   * under the same name is linked rather than duplicated. APR and minimum
   * payment are estimates the user should correct from their statement.
   */
  app.post("/api/debts/import-accounts", async (req) => {
    const hid = req.householdId!;
    const accounts = db
      .prepare(
        `SELECT id, name, type, balance_cents FROM accounts
         WHERE archived = 0 AND household_id = ? AND (type IN ('credit', 'loan') OR balance_cents < 0)`
      )
      .all(hid) as Array<{ id: number; name: string; type: string; balance_cents: number }>;

    const debts = db
      .prepare("SELECT id, lower(name) AS n, account_id FROM debts WHERE household_id = ?")
      .all(hid) as Array<{ id: number; n: string; account_id: number | null }>;
    const linkedAccounts = new Set(debts.map((d) => d.account_id).filter((x) => x !== null));
    const byName = new Map(debts.filter((d) => d.account_id === null).map((d) => [d.n, d.id]));

    const insert = db.prepare(
      "INSERT INTO debts (name, balance_cents, apr, min_payment_cents, household_id, account_id) VALUES (?, ?, ?, ?, ?, ?)"
    );
    const link = db.prepare("UPDATE debts SET account_id = ? WHERE id = ?");

    const created: string[] = [];
    const linked: string[] = [];
    let skipped = 0;
    const run = db.transaction(() => {
      for (const a of accounts) {
        const owed = Math.abs(a.balance_cents);
        if (linkedAccounts.has(a.id)) {
          skipped++;
          continue;
        }
        const sameName = byName.get(a.name.toLowerCase());
        if (sameName !== undefined) {
          link.run(a.id, sameName);
          linked.push(a.name);
          continue;
        }
        if (owed === 0) {
          skipped++;
          continue;
        }
        // Estimated defaults, clearly surfaced in the UI for correction
        const apr = a.type === "loan" ? 7.5 : 21.99;
        const minPayment =
          a.type === "loan" ? Math.max(5000, Math.round(owed * 0.01)) : Math.max(2500, Math.round(owed * 0.02));
        insert.run(a.name, owed, apr, minPayment, hid, a.id);
        created.push(a.name);
      }
    });
    run();
    return {
      created,
      linked,
      skipped,
      note: created.length > 0 ? "APR and minimum payments are estimates — edit them to match your statements." : undefined
    };
  });

  /** Compare snowball vs avalanche for the tracked debts with an optional extra monthly payment. */
  app.post("/api/debts/simulate", async (req, reply) => {
    const b = (req.body ?? {}) as { extra_cents?: number };
    const extra = Number.isFinite(b.extra_cents) ? Math.max(0, Math.round(b.extra_cents!)) : 0;
    const debts = householdDebts(req.householdId!);
    if (debts.length === 0) return reply.code(400).send({ error: "Add at least one debt first." });
    return {
      extra_cents: extra,
      snowball: simulatePayoff(debts, extra, "snowball"),
      avalanche: simulatePayoff(debts, extra, "avalanche")
    };
  });
}

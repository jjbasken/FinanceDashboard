import {
  INVESTMENT_ACTION_LABELS,
  VESTING_ACTIONS,
  formatCents,
  formatPrice,
  sharesToString,
  sharesValueCents,
  type CreateSecurityInput,
  type InvestmentTxn,
  type InvestmentTxnInput,
  type PricePoint,
  type Security,
  type UpdateSecurityInput,
  type VestingTranche,
} from "@fd/shared";
import { and, asc, count, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { DbOrTx } from "../db";
import {
  accounts,
  households,
  investmentTxns,
  prices,
  securities,
  transactions,
  vestingTranches,
} from "../db/schema";
import { findOrCreatePayee, visibleAccount, type Actor } from "./ledger";

const bad = (message: string) => new HTTPException(400, { message });

function isUniqueViolation(err: unknown) {
  return err instanceof Error && /UNIQUE constraint failed: securities\./.test(err.message);
}

export function getSecurity(db: DbOrTx, householdId: number, id: number) {
  const row = db
    .select()
    .from(securities)
    .where(and(eq(securities.id, id), eq(securities.householdId, householdId)))
    .get();
  if (!row) throw new HTTPException(404, { message: "Security not found" });
  return row;
}

/**
 * SQL for "security `s` has shares on hand": its transactions' signed share changes sum to more
 * than zero. A negative sum (bad or partial import data) isn't a position worth pricing. Needs the
 * securities table aliased as `s`.
 *
 * This counts every account in the household, including ones some members can't see: it decides
 * what gets priced, and prices are shared by the household, so every member sees the same answer.
 */
export const heldSql = sql`coalesce((select sum(t.shares) from investment_txns t where t.security_id = s.id), 0) > 0`;

export function listSecurities(db: DbOrTx, householdId: number): Security[] {
  const latest = db.all<{ securityId: number; close: number; date: string }>(sql`
    select p.security_id as securityId, p.close as close, p.date as date
    from prices p
    join securities s on s.id = p.security_id
    where s.household_id = ${householdId}
      and p.date = (select max(date) from prices where security_id = p.security_id)
  `);
  const byId = new Map(latest.map((p) => [p.securityId, p]));
  const held = new Set(
    db
      .all<{ id: number }>(sql`select s.id as id from securities s where s.household_id = ${householdId} and ${heldSql}`)
      .map((r) => r.id),
  );
  return db
    .select({
      id: securities.id,
      symbol: securities.symbol,
      name: securities.name,
      type: securities.type,
      currency: securities.currency,
      autoPrice: securities.autoPrice,
      pricesCheckedAt: securities.pricesCheckedAt,
    })
    .from(securities)
    .where(eq(securities.householdId, householdId))
    .orderBy(asc(securities.symbol))
    .all()
    .map((s) => ({
      ...s,
      held: held.has(s.id),
      latestPrice: byId.get(s.id)?.close ?? null,
      latestPriceDate: byId.get(s.id)?.date ?? null,
    }));
}

export function createSecurity(db: DbOrTx, householdId: number, input: CreateSecurityInput, importBatchId?: number) {
  try {
    return db
      .insert(securities)
      .values({ householdId, ...input, autoPrice: input.autoPrice ?? true, importBatchId })
      .returning()
      .get();
  } catch (err) {
    if (isUniqueViolation(err)) throw new HTTPException(409, { message: `You already have ${input.symbol}` });
    throw err;
  }
}

export function updateSecurity(db: DbOrTx, householdId: number, id: number, input: UpdateSecurityInput) {
  getSecurity(db, householdId, id);
  try {
    db.update(securities).set(input).where(eq(securities.id, id)).run();
  } catch (err) {
    if (isUniqueViolation(err)) throw new HTTPException(409, { message: `You already have ${input.symbol}` });
    throw err;
  }
}

export function deleteSecurity(db: DbOrTx, householdId: number, id: number) {
  getSecurity(db, householdId, id);
  const [used] = db.select({ n: count() }).from(investmentTxns).where(eq(investmentTxns.securityId, id)).all();
  if (used?.n) throw new HTTPException(409, { message: "Delete this security's transactions first" });
  db.delete(securities).where(eq(securities.id, id)).run();
}

/** Every stored price for a security, oldest first. */
export function listPrices(db: DbOrTx, householdId: number, securityId: number): PricePoint[] {
  getSecurity(db, householdId, securityId);
  return db
    .select({ date: prices.date, close: prices.close, source: prices.source })
    .from(prices)
    .where(eq(prices.securityId, securityId))
    .orderBy(asc(prices.date))
    .all();
}

export function setManualPrice(db: DbOrTx, householdId: number, securityId: number, date: string, close: number) {
  getSecurity(db, householdId, securityId);
  db.insert(prices)
    .values({ securityId, date, close, source: "manual" })
    .onConflictDoUpdate({ target: [prices.securityId, prices.date], set: { close, source: "manual" } })
    .run();
}

// --- Investment transactions ---

type Row = typeof investmentTxns.$inferSelect;

function toApi(r: Row, vesting: VestingTranche[] = []): InvestmentTxn {
  return {
    id: r.id,
    accountId: r.accountId,
    securityId: r.securityId,
    date: r.date,
    action: r.action,
    shares: r.shares,
    price: r.price,
    fees: r.fees,
    amount: r.amount,
    transactionId: r.transactionId,
    notes: r.notes,
    splitNew: r.splitNew,
    splitOld: r.splitOld,
    vesting,
  };
}

/** Vest dates for some investment transactions, oldest first. */
export function loadVesting(db: DbOrTx, txnIds: number[]) {
  const out = new Map<number, VestingTranche[]>();
  // Chunked to stay well under SQLite's bound-parameter limit.
  for (let i = 0; i < txnIds.length; i += 500) {
    const rows = db
      .select({ txnId: vestingTranches.investmentTxnId, date: vestingTranches.date, shares: vestingTranches.shares })
      .from(vestingTranches)
      .where(inArray(vestingTranches.investmentTxnId, txnIds.slice(i, i + 500)))
      .orderBy(asc(vestingTranches.date), asc(vestingTranches.id))
      .all();
    for (const r of rows) {
      const list = out.get(r.txnId) ?? [];
      list.push({ date: r.date, shares: r.shares });
      out.set(r.txnId, list);
    }
  }
  return out;
}

/**
 * The schedule to keep for a transaction: the one given, or (when it's left out on an update)
 * the existing one. Checks it fits the action, the date and the shares bought. Changing a
 * scheduled purchase to another action needs `vesting: []`, so a schedule is never dropped
 * without being asked to.
 */
function checkVesting(input: InvestmentTxnInput, existing: VestingTranche[]): VestingTranche[] {
  const tranches = [...(input.vesting ?? existing)];
  if (tranches.length && !VESTING_ACTIONS.includes(input.action)) {
    throw bad(
      input.vesting
        ? "Only buys and shares moved in can have a vesting schedule"
        : "Clear this transaction's vesting schedule (send vesting: []) before changing it to another kind of transaction",
    );
  }
  tranches.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  if (tranches[0] && tranches[0].date < input.date) throw bad("Vest dates can't be before the transaction date");
  const scheduled = tranches.reduce((sum, t) => sum + t.shares, 0);
  if (scheduled > (input.shares ?? 0)) throw bad("The vest dates add up to more shares than this transaction has");
  return tranches;
}

function saveVesting(db: DbOrTx, txnId: number, tranches: VestingTranche[]) {
  db.delete(vestingTranches).where(eq(vestingTranches.investmentTxnId, txnId)).run();
  if (tranches.length) {
    db.insert(vestingTranches)
      .values(tranches.map((t) => ({ investmentTxnId: txnId, date: t.date, shares: t.shares })))
      .run();
  }
}

/** Investment transactions in the accounts the viewer can see, newest first. */
export function listInvestmentTxns(
  db: DbOrTx,
  viewer: Actor,
  filter: { accountId?: number; securityId?: number } = {},
): InvestmentTxn[] {
  const conds = [
    eq(investmentTxns.householdId, viewer.householdId),
    or(isNull(accounts.ownerId), eq(accounts.ownerId, viewer.userId)),
  ];
  if (filter.accountId) conds.push(eq(investmentTxns.accountId, filter.accountId));
  if (filter.securityId) conds.push(eq(investmentTxns.securityId, filter.securityId));
  const rows = db
    .select({ txn: investmentTxns })
    .from(investmentTxns)
    .innerJoin(accounts, eq(accounts.id, investmentTxns.accountId))
    .where(and(...conds))
    .orderBy(desc(investmentTxns.date), desc(investmentTxns.id))
    .all();
  const vesting = loadVesting(
    db,
    rows.filter((r) => VESTING_ACTIONS.includes(r.txn.action)).map((r) => r.txn.id),
  );
  return rows.map((r) => toApi(r.txn, vesting.get(r.txn.id)));
}

function getRow(db: DbOrTx, householdId: number, id: number) {
  const row = db
    .select()
    .from(investmentTxns)
    .where(and(eq(investmentTxns.id, id), eq(investmentTxns.householdId, householdId)))
    .get();
  if (!row) throw new HTTPException(404, { message: "Investment transaction not found" });
  return row;
}

/** Shares held in an account on a date (inclusive), ignoring one transaction being edited. */
function positionOn(db: DbOrTx, accountId: number, securityId: number, date: string, excludeId?: number) {
  const conds = [
    eq(investmentTxns.accountId, accountId),
    eq(investmentTxns.securityId, securityId),
    sql`${investmentTxns.date} <= ${date}`,
  ];
  if (excludeId) conds.push(ne(investmentTxns.id, excludeId));
  const [row] = db
    .select({ n: sql<number>`coalesce(sum(${investmentTxns.shares}), 0)` })
    .from(investmentTxns)
    .where(and(...conds))
    .all();
  return row?.n ?? 0;
}

/**
 * Walk a holding's history in order: recompute each split's share change from its ratio (so
 * editing an earlier buy carries through later splits), and reject any change that would leave
 * the account short of shares at some point. Imported splits without a ratio keep their change.
 */
function settleHolding(db: DbOrTx, accountId: number, securityId: number, symbol: string) {
  const rows = db
    .select({
      id: investmentTxns.id,
      date: investmentTxns.date,
      shares: investmentTxns.shares,
      splitNew: investmentTxns.splitNew,
      splitOld: investmentTxns.splitOld,
    })
    .from(investmentTxns)
    .where(and(eq(investmentTxns.accountId, accountId), eq(investmentTxns.securityId, securityId)))
    .orderBy(asc(investmentTxns.date), asc(investmentTxns.id))
    .all();
  let held = 0;
  for (const r of rows) {
    let change = r.shares;
    if (r.splitNew && r.splitOld) {
      if (held <= 0) throw bad(`There are no ${symbol} shares to split on ${r.date}`);
      change = Math.round((held * r.splitNew) / r.splitOld) - held;
      if (change !== r.shares)
        db.update(investmentTxns).set({ shares: change }).where(eq(investmentTxns.id, r.id)).run();
    }
    held += change;
    if (held < 0) throw bad(`That would leave the account short of ${symbol} shares on ${r.date}`);
  }
}

interface Normalised {
  shares: number;
  price: number;
  fees: number;
  amount: number;
  /** Cash moving in (+) or out (-) of the account. */
  cash: number;
  notes: string;
}

function need<T>(value: T | undefined, message: string): T {
  if (value === undefined || value === 0) throw bad(message);
  return value;
}

/** Work out shares, amounts and cash for an action from the user's input. */
function normalise(input: InvestmentTxnInput, held: number): Normalised {
  const fees = input.fees ?? 0;
  const notes = input.notes ?? "";
  switch (input.action) {
    case "buy": {
      const shares = need(input.shares, "Enter the number of shares");
      const price = need(input.price, "Enter the price per share");
      const amount = input.amount ?? sharesValueCents(shares, price) + fees;
      return { shares, price, fees, amount, cash: -amount, notes };
    }
    case "sell": {
      const shares = need(input.shares, "Enter the number of shares");
      const price = need(input.price, "Enter the price per share");
      if (shares > held) throw bad("You can't sell more shares than you hold on that date");
      const amount = input.amount ?? sharesValueCents(shares, price) - fees;
      return { shares: -shares, price, fees, amount, cash: amount, notes };
    }
    case "dividend": {
      const amount = need(input.amount, "Enter the dividend amount");
      return { shares: 0, price: 0, fees: 0, amount, cash: amount, notes };
    }
    case "reinvest": {
      const shares = need(input.shares, "Enter the number of shares bought");
      const price = need(input.price, "Enter the price per share");
      const amount = input.amount ?? sharesValueCents(shares, price);
      return { shares, price, fees: 0, amount, cash: 0, notes };
    }
    case "split": {
      const ratioNew = need(input.splitNew, "Enter the split ratio");
      const ratioOld = need(input.splitOld, "Enter the split ratio");
      if (ratioNew === ratioOld) throw bad("A split needs a ratio other than 1 for 1");
      if (held <= 0) throw bad("There are no shares to split on that date");
      const delta = Math.round((held * ratioNew) / ratioOld) - held;
      return {
        shares: delta,
        price: 0,
        fees: 0,
        amount: 0,
        cash: 0,
        notes: notes || `${ratioNew} for ${ratioOld} split`,
      };
    }
    case "transfer_in": {
      const shares = need(input.shares, "Enter the number of shares");
      return { shares, price: 0, fees: 0, amount: input.amount ?? 0, cash: 0, notes };
    }
    case "transfer_out": {
      const shares = need(input.shares, "Enter the number of shares");
      if (shares > held) throw bad("You can't move out more shares than you hold on that date");
      return { shares: -shares, price: 0, fees: 0, amount: 0, cash: 0, notes };
    }
  }
}

/** Create, update or remove the register row that mirrors an investment transaction's cash. */
function syncCash(
  db: DbOrTx,
  actor: Actor,
  existingId: number | null,
  values: { accountId: number; date: string; action: InvestmentTxnInput["action"]; symbol: string } & Normalised,
): number | null {
  if (values.cash === 0) {
    if (existingId) db.delete(transactions).where(eq(transactions.id, existingId)).run();
    return null;
  }
  const payee = findOrCreatePayee(db, actor.householdId, `${INVESTMENT_ACTION_LABELS[values.action]} ${values.symbol}`);
  const currency =
    db.select({ c: households.currency }).from(households).where(eq(households.id, actor.householdId)).get()?.c ??
    "USD";
  const detail =
    values.action === "dividend"
      ? ""
      : `${sharesToString(Math.abs(values.shares))} @ ${formatPrice(values.price, currency)}${values.fees ? ` + ${formatCents(values.fees, currency)} fees` : ""}`;
  const notes = [detail, values.notes].filter(Boolean).join(" · ");
  const row = {
    accountId: values.accountId,
    date: values.date,
    amount: values.cash,
    payeeId: payee.id,
    categoryId: null,
    notes,
    updatedBy: actor.userId,
  };
  if (existingId) {
    db.update(transactions).set(row).where(eq(transactions.id, existingId)).run();
    return existingId;
  }
  return db
    .insert(transactions)
    .values({ ...row, householdId: actor.householdId, createdBy: actor.userId })
    .returning({ id: transactions.id })
    .get().id;
}

export function createInvestmentTxn(
  db: DbOrTx,
  actor: Actor,
  input: InvestmentTxnInput,
  extra: { importedId?: string; importBatchId?: number } = {},
) {
  if (visibleAccount(db, actor, input.accountId).budgetOnly) throw bad("Investments need a real account");
  const security = getSecurity(db, actor.householdId, input.securityId);
  const vesting = checkVesting(input, []);
  const n = normalise(input, positionOn(db, input.accountId, input.securityId, input.date));
  const transactionId = syncCash(db, actor, null, { ...input, symbol: security.symbol, ...n });
  if (transactionId && extra.importBatchId) {
    db.update(transactions)
      .set({ importBatchId: extra.importBatchId, importedId: extra.importedId ? `${extra.importedId}:cash` : null })
      .where(eq(transactions.id, transactionId))
      .run();
  }
  const row = db
    .insert(investmentTxns)
    .values({
      householdId: actor.householdId,
      accountId: input.accountId,
      securityId: input.securityId,
      date: input.date,
      action: input.action,
      shares: n.shares,
      price: n.price,
      fees: n.fees,
      amount: n.amount,
      notes: n.notes,
      splitNew: input.action === "split" ? (input.splitNew ?? null) : null,
      splitOld: input.action === "split" ? (input.splitOld ?? null) : null,
      transactionId,
      importedId: extra.importedId,
      importBatchId: extra.importBatchId,
      createdBy: actor.userId,
      updatedBy: actor.userId,
    })
    .returning()
    .get();
  saveVesting(db, row.id, vesting);
  settleHolding(db, input.accountId, input.securityId, security.symbol);
  return row.id;
}

export function updateInvestmentTxn(db: DbOrTx, actor: Actor, id: number, input: InvestmentTxnInput) {
  const existing = getRow(db, actor.householdId, id);
  visibleAccount(db, actor, existing.accountId);
  if (visibleAccount(db, actor, input.accountId).budgetOnly) throw bad("Investments need a real account");
  const security = getSecurity(db, actor.householdId, input.securityId);
  const vesting = checkVesting(input, loadVesting(db, [id]).get(id) ?? []);
  const n = normalise(input, positionOn(db, input.accountId, input.securityId, input.date, id));
  const transactionId = syncCash(db, actor, existing.transactionId, { ...input, symbol: security.symbol, ...n });
  db.update(investmentTxns)
    .set({
      accountId: input.accountId,
      securityId: input.securityId,
      date: input.date,
      action: input.action,
      shares: n.shares,
      price: n.price,
      fees: n.fees,
      amount: n.amount,
      notes: n.notes,
      splitNew: input.action === "split" ? (input.splitNew ?? null) : null,
      splitOld: input.action === "split" ? (input.splitOld ?? null) : null,
      transactionId,
      updatedBy: actor.userId,
    })
    .where(eq(investmentTxns.id, id))
    .run();
  saveVesting(db, id, vesting);
  settleHolding(db, input.accountId, input.securityId, security.symbol);
  if (existing.accountId !== input.accountId || existing.securityId !== input.securityId) {
    const old = getSecurity(db, actor.householdId, existing.securityId);
    settleHolding(db, existing.accountId, existing.securityId, old.symbol);
  }
}

export function deleteInvestmentTxn(db: DbOrTx, actor: Actor, id: number) {
  const { householdId } = actor;
  const row = getRow(db, householdId, id);
  visibleAccount(db, actor, row.accountId);
  db.delete(investmentTxns).where(eq(investmentTxns.id, id)).run();
  if (row.transactionId) db.delete(transactions).where(eq(transactions.id, row.transactionId)).run();
  settleHolding(db, row.accountId, row.securityId, getSecurity(db, householdId, row.securityId).symbol);
}

import { askConfirm } from "./Feedback";
import {
  INVESTMENT_ACTIONS,
  INVESTMENT_ACTION_LABELS,
  PRICE_SOURCE_LABELS,
  SECURITY_TYPES,
  SECURITY_TYPE_LABELS,
  VESTING_ACTIONS,
  addMonthsToDate,
  centsToInput,
  evenVestingSchedule,
  formatCents,
  formatPrice,
  evaluateCents,
  parsePrice,
  parseShares,
  priceToString,
  sharesToString,
  sharesValueCents,
  type Account,
  type InvestmentAction,
  type InvestmentTxn,
  type Security,
  type SecurityLookup,
  type SecurityType,
  type VestingTranche,
} from "@fd/shared";
import { useMutation } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { api } from "../api";
import { formatDate, formatTimestamp, today, useLedgerMutation, usePriceHistory } from "../ledger";
import { AmountInput } from "./AmountInput";
import { Dialog } from "./Dialog";
import { PriceChart } from "./InvestmentCharts";

const NEEDS_SHARES: InvestmentAction[] = ["buy", "sell", "reinvest", "transfer_in", "transfer_out"];
const NEEDS_PRICE: InvestmentAction[] = ["buy", "sell", "reinvest"];

export function InvestmentTxnDialog(props: {
  txn?: InvestmentTxn;
  accounts: Account[];
  securities: Security[];
  defaults?: { accountId?: number; securityId?: number };
  onClose: () => void;
  onAddSecurity: () => void;
}) {
  const t = props.txn;
  const [accountId, setAccountId] = useState(t?.accountId ?? props.defaults?.accountId ?? props.accounts[0]?.id ?? 0);
  const [securityId, setSecurityId] = useState(
    t?.securityId ?? props.defaults?.securityId ?? props.securities[0]?.id ?? 0,
  );
  const [action, setAction] = useState<InvestmentAction>(t?.action ?? "buy");
  const [date, setDate] = useState(t?.date ?? today());
  const [shares, setShares] = useState(t && t.action !== "split" && t.shares ? sharesToString(Math.abs(t.shares)) : "");
  const [price, setPrice] = useState(t?.price ? priceToString(t.price) : "");
  const [fees, setFees] = useState(t?.fees ? centsToInput(t.fees) : "");
  const [amount, setAmount] = useState(
    t && (t.action === "dividend" || t.action === "transfer_in") ? centsToInput(t.amount) : "",
  );
  const [total, setTotal] = useState("");
  const [splitNew, setSplitNew] = useState(String(t?.splitNew ?? 2));
  const [splitOld, setSplitOld] = useState(String(t?.splitOld ?? 1));
  const [notes, setNotes] = useState(t?.action === "split" ? "" : (t?.notes ?? ""));
  const [vests, setVests] = useState<VestRow[]>(
    (t?.vesting ?? []).map((v) => ({ date: v.date, shares: sharesToString(v.shares) })),
  );
  const [vesting, setVesting] = useState(vests.length > 0);
  const [fillPlan, setFillPlan] = useState<FillPlan>({ count: "4", every: "12", first: "" });
  const [error, setError] = useState<string | null>(null);

  const save = useLedgerMutation((body: unknown) =>
    t ? api.put(`/investments/transactions/${t.id}`, body) : api.post("/investments/transactions", body),
  );
  const remove = useLedgerMutation(() => api.delete(`/investments/transactions/${t!.id}`));

  const sharesMicro = shares.trim() ? parseShares(shares) : undefined;
  const priceMicros = price.trim() ? parsePrice(price) : undefined;
  const feeCents = fees.trim() ? evaluateCents(fees) : 0;
  const gross = sharesMicro && priceMicros ? sharesValueCents(sharesMicro, priceMicros) : null;
  const computed =
    gross === null || feeCents === null
      ? null
      : action === "buy"
        ? gross + feeCents
        : action === "sell"
          ? gross - feeCents
          : gross;

  function submit() {
    const body: Record<string, unknown> = { accountId, securityId, date, action, notes };
    if (!accountId) return setError("Pick an account");
    if (!securityId) return setError("Pick a security");
    if (NEEDS_SHARES.includes(action)) {
      if (!sharesMicro) return setError("Enter the number of shares, like 12.5");
      body.shares = sharesMicro;
    }
    if (NEEDS_PRICE.includes(action)) {
      if (!priceMicros) return setError("Enter the price per share, like 101.25");
      body.price = priceMicros;
    }
    if (action === "buy" || action === "sell") {
      if (feeCents === null || feeCents < 0) return setError("Enter fees as an amount, like 4.95");
      body.fees = feeCents;
      if (total.trim()) {
        const exact = evaluateCents(total);
        if (exact === null || exact < 0) return setError("Enter the total as an amount, like 1,234.56");
        body.amount = exact;
      }
    }
    if (action === "dividend" || action === "transfer_in") {
      const cents = evaluateCents(amount);
      if (cents === null || cents < 0 || (action === "dividend" && cents === 0)) {
        return setError(action === "dividend" ? "Enter the dividend amount" : "Enter the cost basis");
      }
      body.amount = cents;
    }
    if (VESTING_ACTIONS.includes(action)) {
      let rows = vesting ? vests : [];
      if (vesting && rows.length === 0) {
        // The box is ticked but "Fill in dates" wasn't clicked: fill them in from the plan rather
        // than quietly saving no schedule.
        const filled = fillVests(fillPlan, date, sharesMicro ?? null);
        if (typeof filled === "string") return setError(filled);
        rows = filled;
        setVests(filled);
      }
      const tranches: VestingTranche[] = [];
      for (const v of rows) {
        const micro = parseShares(v.shares);
        if (!v.date) return setError("Enter a date for each vest");
        if (!micro) return setError("Enter the shares for each vest, like 25");
        if (v.date < date) return setError("Vest dates can't be before the transaction date");
        tranches.push({ date: v.date, shares: micro });
      }
      if (sharesMicro && tranches.reduce((sum, v) => sum + v.shares, 0) > sharesMicro) {
        return setError("The vest dates add up to more shares than this transaction has");
      }
      body.vesting = tranches;
    } else if (t?.vesting.length) {
      // Switching a scheduled purchase to another action removes its schedule, as the note says.
      body.vesting = [];
    }
    if (action === "split") {
      body.splitNew = Number(splitNew);
      body.splitOld = Number(splitOld);
      if (!Number.isInteger(body.splitNew) || !Number.isInteger(body.splitOld) || !splitNew || !splitOld) {
        return setError("Enter the split ratio as whole numbers, like 2 for 1");
      }
    }
    setError(null);
    save.mutate(body, { onSuccess: props.onClose });
  }

  return (
    <Dialog
      title={t ? "Edit investment transaction" : "Add investment transaction"}
      wide
      submitLabel={t ? "Save" : "Add"}
      onClose={props.onClose}
      onSubmit={submit}
      pending={save.isPending}
      error={error ?? save.error?.message ?? remove.error?.message}
    >
      <div className="field-row">
        <label className="field">
          <span>Account</span>
          <select value={accountId} onChange={(e) => setAccountId(Number(e.target.value))}>
            {props.accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Date</span>
          <input type="date" value={date} onChange={(e) => setDate(e.target.value)} required />
        </label>
      </div>
      <div className="field-row">
        <label className="field">
          <span>Action</span>
          <select value={action} onChange={(e) => setAction(e.target.value as InvestmentAction)}>
            {INVESTMENT_ACTIONS.map((a) => (
              <option key={a} value={a}>
                {INVESTMENT_ACTION_LABELS[a]}
              </option>
            ))}
          </select>
        </label>
        <div className="field">
          <span>
            Security{" "}
            <button type="button" className="link-button field-link" onClick={props.onAddSecurity}>
              add new
            </button>
          </span>
          <select aria-label="Security" value={securityId} onChange={(e) => setSecurityId(Number(e.target.value))}>
            {props.securities.length === 0 && <option value={0}>Add a security first</option>}
            {props.securities.map((s) => (
              <option key={s.id} value={s.id}>
                {s.symbol}: {s.name}
              </option>
            ))}
          </select>
        </div>
      </div>

      {(NEEDS_SHARES.includes(action) || NEEDS_PRICE.includes(action)) && (
        <div className="field-row">
          <label className="field">
            <span>Shares</span>
            <input value={shares} onChange={(e) => setShares(e.target.value)} inputMode="decimal" placeholder="0" />
          </label>
          {NEEDS_PRICE.includes(action) && (
            <label className="field">
              <span>Price per share</span>
              <input value={price} onChange={(e) => setPrice(e.target.value)} inputMode="decimal" placeholder="0.00" />
            </label>
          )}
          {action === "transfer_in" && (
            <label className="field">
              <span>Cost basis</span>
              <AmountInput value={amount} onChange={setAmount} placeholder="0.00" />
            </label>
          )}
        </div>
      )}
      {(action === "buy" || action === "sell") && (
        <div className="field-row">
          <label className="field">
            <span>Fees</span>
            <AmountInput value={fees} onChange={setFees} placeholder="0.00" />
          </label>
          <label className="field">
            <span>{action === "buy" ? "Total paid" : "Total received"}</span>
            <AmountInput
              value={total}
              onChange={setTotal}
              placeholder={computed !== null ? centsToInput(computed) : "0.00"}
            />
          </label>
        </div>
      )}
      {action === "dividend" && (
        <label className="field">
          <span>Amount received</span>
          <AmountInput value={amount} onChange={setAmount} placeholder="0.00" />
        </label>
      )}
      {action === "split" && (
        <div className="field-row">
          <label className="field">
            <span>New shares</span>
            <input value={splitNew} onChange={(e) => setSplitNew(e.target.value)} inputMode="numeric" />
          </label>
          <label className="field">
            <span>For every old shares</span>
            <input value={splitOld} onChange={(e) => setSplitOld(e.target.value)} inputMode="numeric" />
          </label>
        </div>
      )}
      {(action === "buy" || action === "sell") && computed !== null && !total.trim() && (
        <small className="muted">
          {action === "buy" ? "Cash out" : "Cash in"}: {formatCents(computed)}. Enter the total from your statement if
          it differs.
        </small>
      )}
      {action === "reinvest" && <small className="muted">A dividend used to buy shares: no cash moves.</small>}
      {!VESTING_ACTIONS.includes(action) && (t?.vesting.length ?? 0) > 0 && (
        <small className="muted">Saving as {INVESTMENT_ACTION_LABELS[action].toLowerCase()} removes its vesting schedule.</small>
      )}
      {VESTING_ACTIONS.includes(action) && (
        <VestingEditor
          on={vesting}
          onToggle={setVesting}
          rows={vests}
          onChange={setVests}
          plan={fillPlan}
          onPlanChange={setFillPlan}
          txnDate={date}
          totalShares={sharesMicro ?? null}
          onError={setError}
        />
      )}
      <label className="field">
        <span>Notes</span>
        <input value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={1000} />
      </label>
      {t && (
        <button
          type="button"
          className="link-button danger"
          onClick={async () => {
            if ((await askConfirm("Delete this investment transaction? Its cash entry in the register is deleted too."))) {
              remove.mutate(undefined, { onSuccess: props.onClose });
            }
          }}
        >
          Delete this transaction
        </button>
      )}
    </Dialog>
  );
}

interface VestRow {
  date: string;
  shares: string;
}

/** The "Fill in dates" settings: how many vests, the months between them and the first date. */
interface FillPlan {
  count: string;
  every: string;
  first: string;
}

/** The first vest date to use: the one entered, or a year after the transaction. */
function firstVestDate(plan: FillPlan, txnDate: string) {
  return plan.first || (txnDate ? addMonthsToDate(txnDate, 12) : "");
}

/** Equal vests from a fill plan, or a message saying what's missing. */
function fillVests(plan: FillPlan, txnDate: string, totalShares: number | null): VestRow[] | string {
  const n = Number(plan.count);
  const months = Number(plan.every);
  const firstDate = firstVestDate(plan, txnDate);
  if (!totalShares) return "Enter the number of shares first";
  if (!Number.isInteger(n) || n < 1 || n > 240) return "Enter how many vests, like 4";
  if (!Number.isInteger(months) || months < 1 || months > 120) return "Enter the months between vests, like 12";
  if (!firstDate) return "Enter the first vest date";
  return evenVestingSchedule(totalShares, n, firstDate, months).map((v) => ({
    date: v.date,
    shares: sharesToString(v.shares),
  }));
}

/**
 * The vest dates of a buy or shares moved in. "Fill in" spreads the shares evenly (25% a year
 * for 4 years, say); each date can then be adjusted, removed or added to by hand.
 */
function VestingEditor(props: {
  on: boolean;
  onToggle: (on: boolean) => void;
  rows: VestRow[];
  onChange: (rows: VestRow[]) => void;
  plan: FillPlan;
  onPlanChange: (plan: FillPlan) => void;
  txnDate: string;
  totalShares: number | null;
  onError: (message: string | null) => void;
}) {
  const { plan } = props;
  const setPlan = (patch: Partial<FillPlan>) => props.onPlanChange({ ...plan, ...patch });
  const firstDate = firstVestDate(plan, props.txnDate);

  const scheduled = props.rows.reduce((sum, r) => sum + (parseShares(r.shares) ?? 0), 0);
  const set = (i: number, patch: Partial<VestRow>) =>
    props.onChange(props.rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  function fill() {
    const filled = fillVests(plan, props.txnDate, props.totalShares);
    if (typeof filled === "string") return props.onError(filled);
    props.onError(null);
    props.onChange(filled);
  }

  return (
    <div className="vesting">
      <label className="checkbox">
        <input type="checkbox" checked={props.on} onChange={(e) => props.onToggle(e.target.checked)} />
        <span>
          These shares vest over time <small className="muted">(company stock, RSUs, restricted shares)</small>
        </span>
      </label>
      {props.on && (
        <>
          <div className="vesting-fill">
            <label className="field">
              <span>Vests</span>
              <input value={plan.count} onChange={(e) => setPlan({ count: e.target.value })} inputMode="numeric" />
            </label>
            <label className="field">
              <span>Months apart</span>
              <input value={plan.every} onChange={(e) => setPlan({ every: e.target.value })} inputMode="numeric" />
            </label>
            <label className="field">
              <span>First vest</span>
              <input type="date" value={firstDate} onChange={(e) => setPlan({ first: e.target.value })} />
            </label>
            <button type="button" className="btn" onClick={fill}>
              {props.rows.length ? "Fill in again" : "Fill in dates"}
            </button>
          </div>
          {props.rows.length > 0 && (
            <ol className="vesting-rows">
              {props.rows.map((r, i) => (
                <li key={i}>
                  <input
                    type="date"
                    aria-label={`Vest ${i + 1} date`}
                    value={r.date}
                    onChange={(e) => set(i, { date: e.target.value })}
                  />
                  <input
                    aria-label={`Vest ${i + 1} shares`}
                    value={r.shares}
                    onChange={(e) => set(i, { shares: e.target.value })}
                    inputMode="decimal"
                    placeholder="Shares"
                  />
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={`Remove vest ${i + 1}`}
                    onClick={() => props.onChange(props.rows.filter((_, j) => j !== i))}
                  >
                    ×
                  </button>
                </li>
              ))}
            </ol>
          )}
          <button
            type="button"
            className="link-button vesting-add"
            onClick={() => props.onChange([...props.rows, { date: "", shares: "" }])}
          >
            Add a vest date
          </button>
          {props.rows.length > 0 && props.totalShares ? (
            <small className={scheduled > props.totalShares ? "negative" : "muted"}>
              {sharesToString(scheduled)} of {sharesToString(props.totalShares)} shares scheduled
              {scheduled > props.totalShares
                ? ", more than this transaction has."
                : scheduled < props.totalShares
                  ? `; the other ${sharesToString(props.totalShares - scheduled)} vest on ${props.txnDate ? formatDate(props.txnDate) : "the transaction date"}.`
                  : "."}
            </small>
          ) : null}
        </>
      )}
    </div>
  );
}

export function SecurityDialog(props: { security?: Security; onClose: (created?: Security) => void }) {
  const s = props.security;
  const [symbol, setSymbol] = useState(s?.symbol ?? "");
  const [name, setName] = useState(s?.name ?? "");
  const [type, setType] = useState<SecurityType>(s?.type ?? "etf");
  const [autoPrice, setAutoPrice] = useState(s?.autoPrice ?? true);
  const [priceDate, setPriceDate] = useState(today());
  const [manual, setManual] = useState("");
  const [lookupNote, setLookupNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const save = useLedgerMutation((body: unknown) =>
    s
      ? api.patch<Security>(`/investments/securities/${s.id}`, body)
      : api.post<Security>("/investments/securities", body),
  );
  const remove = useLedgerMutation(() => api.delete(`/investments/securities/${s!.id}`));
  const addPrice = useLedgerMutation((body: unknown) => api.post(`/investments/securities/${s!.id}/prices`, body));
  const lookup = useMutation({
    mutationFn: (sym: string) =>
      api.get<SecurityLookup>(`/investments/securities/lookup?symbol=${encodeURIComponent(sym)}`),
  });

  function findSymbol() {
    if (!symbol.trim()) return;
    lookup.mutate(symbol.trim(), {
      onSuccess: (found) => {
        setSymbol(found.symbol);
        setName(found.name);
        setType(found.type);
        setLookupNote(found.price ? `Last price ${found.currency} ${priceToString(found.price)}` : null);
      },
      onError: () => setLookupNote("Not found. You can still add it and enter prices yourself."),
    });
  }

  return (
    <Dialog
      title={s ? `Edit ${s.symbol}` : "Add a security"}
      wide={!!s}
      submitLabel={s ? "Save" : "Add security"}
      onClose={() => props.onClose()}
      onSubmit={() => {
        setError(null);
        save.mutate(
          { symbol, name, type, autoPrice },
          { onSuccess: (created) => props.onClose(s ? undefined : created) },
        );
      }}
      pending={save.isPending}
      error={error ?? save.error?.message ?? remove.error?.message ?? addPrice.error?.message}
    >
      <div className="field-row">
        <label className="field">
          <span>Ticker symbol</span>
          <input
            value={symbol}
            onChange={(e) => setSymbol(e.target.value.toUpperCase())}
            onBlur={() => !s && !name && findSymbol()}
            placeholder="VTI"
            autoFocus={!s}
            required
            maxLength={24}
          />
        </label>
        <div className="field">
          <span aria-hidden>&nbsp;</span>
          <button type="button" className="btn" onClick={findSymbol} disabled={lookup.isPending}>
            {lookup.isPending ? "Looking up…" : "Look up"}
          </button>
        </div>
      </div>
      {lookupNote && <small className="muted">{lookupNote}</small>}
      <label className="field">
        <span>Name</span>
        <input value={name} onChange={(e) => setName(e.target.value)} required maxLength={120} />
      </label>
      <label className="field">
        <span>Type</span>
        <select value={type} onChange={(e) => setType(e.target.value as SecurityType)}>
          {SECURITY_TYPES.map((x) => (
            <option key={x} value={x}>
              {SECURITY_TYPE_LABELS[x]}
            </option>
          ))}
        </select>
      </label>
      <label className="checkbox">
        <input type="checkbox" checked={autoPrice} onChange={(e) => setAutoPrice(e.target.checked)} />
        <span>
          Fetch prices automatically <small className="muted">(daily from Yahoo Finance, while you hold shares)</small>
        </span>
      </label>
      {s && <PriceHistory security={s} autoPrice={autoPrice} />}
      {s && (
        <div className="manual-price">
          <strong>Enter a price</strong>
          <div className="field-row">
            <input
              type="date"
              aria-label="Price date"
              value={priceDate}
              onChange={(e) => setPriceDate(e.target.value)}
            />
            <input
              aria-label="Price"
              value={manual}
              onChange={(e) => setManual(e.target.value)}
              inputMode="decimal"
              placeholder="0.00"
            />
          </div>
          <button
            type="button"
            className="btn btn-small"
            disabled={addPrice.isPending}
            onClick={async () => {
              const micros = parsePrice(manual);
              if (!micros) return setError("Enter a price, like 101.25");
              setError(null);
              addPrice.mutate({ date: priceDate, price: micros }, { onSuccess: () => setManual("") });
            }}
          >
            Save price
          </button>
          {addPrice.isSuccess && <small className="positive">Saved.</small>}
        </div>
      )}
      {s && (
        <button
          type="button"
          className="link-button danger"
          onClick={async () => {
            if ((await askConfirm(`Delete ${s.symbol} and its price history?`)))
              remove.mutate(undefined, { onSuccess: () => props.onClose() });
          }}
        >
          Delete security
        </button>
      )}
    </Dialog>
  );
}

const PRICE_RANGES = [
  ["3m", "3M", 3],
  ["1y", "1Y", 12],
  ["5y", "5Y", 60],
  ["all", "All", null],
] as const;
const RECENT_PRICES = 5;

/** A security's stored daily closes: when they were last fetched, a chart, and the latest few with their source. */
function PriceHistory(props: { security: Security; autoPrice: boolean }) {
  const s = props.security;
  const history = usePriceHistory(s.id);
  const [range, setRange] = useState<(typeof PRICE_RANGES)[number][0]>("1y");
  const points = useMemo(() => {
    const all = history.data ?? [];
    const months = PRICE_RANGES.find(([key]) => key === range)![2];
    if (months === null) return all;
    const from = addMonthsToDate(today(), -months);
    return all.filter((p) => p.date >= from);
  }, [history.data, range]);
  const recent = (history.data ?? []).slice(-RECENT_PRICES).reverse();

  return (
    <div className="price-history">
      <div className="card-head">
        <strong>Price history</strong>
        <div className="segmented" role="group" aria-label="Time range">
          {PRICE_RANGES.map(([key, label]) => (
            <button
              type="button"
              key={key}
              className={range === key ? "active" : undefined}
              onClick={() => setRange(key)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      <small className="muted">
        {props.autoPrice
          ? !s.held
            ? `Prices aren't fetched while you hold no shares${s.pricesCheckedAt ? `; last checked with Yahoo Finance ${formatTimestamp(s.pricesCheckedAt)}` : ""}.`
            : s.pricesCheckedAt
            ? `Prices last checked with Yahoo Finance ${formatTimestamp(s.pricesCheckedAt)}.`
            : "Not checked with Yahoo Finance yet."
          : "Prices are entered by hand."}
      </small>
      {history.error ? (
        <p className="error-text">{history.error.message}</p>
      ) : !history.data ? (
        <p className="muted">Loading…</p>
      ) : points.length > 1 ? (
        <PriceChart points={points} fineDates={range === "3m" || range === "1y"} />
      ) : (
        <p className="muted">{history.data.length ? "Not enough prices in this range to chart." : "No prices yet."}</p>
      )}
      {recent.length > 0 && (
        <table className="data-table">
          <thead>
            <tr>
              <th>Date</th>
              <th className="amount">Close</th>
              <th>Source</th>
            </tr>
          </thead>
          <tbody>
            {recent.map((p) => (
              <tr key={p.date}>
                <td>{formatDate(p.date)}</td>
                <td className="amount">{formatPrice(p.close)}</td>
                <td className="muted">{PRICE_SOURCE_LABELS[p.source]}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

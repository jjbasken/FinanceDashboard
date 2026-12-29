import {
  addMonths,
  centsToInput,
  estimateLoanPayment,
  evaluateCents,
  formatCents,
  formatMonth,
  formatMonthCount,
  monthlyInterest,
  parseRate,
  projectPayoff,
  rateToInput,
  type Account,
  type Payoff,
  type Transaction,
} from "@fd/shared";
import { useState } from "react";
import { api } from "../api";
import { today, useLedgerMutation } from "../ledger";
import { AmountInput } from "./AmountInput";
import { Dialog } from "./Dialog";
import { PayoffChart } from "./PayoffChart";

/** The slider moves in $5 steps. */
const SLIDER_STEP = 500;

function LoanTermsDialog(props: { account: Account; onClose: () => void }) {
  const { account } = props;
  const [rate, setRate] = useState(account.loanRate === null ? "" : rateToInput(account.loanRate));
  const [payment, setPayment] = useState(account.loanPayment === null ? "" : centsToInput(account.loanPayment));
  const [current, setCurrent] = useState(
    account.loanCurrentPayment === null ? "" : centsToInput(account.loanCurrentPayment),
  );
  const [invalid, setInvalid] = useState<string | null>(null);
  const save = useLedgerMutation((body: unknown) => api.patch(`/accounts/${account.id}`, body));

  function submit() {
    const loanRate = parseRate(rate);
    const loanPayment = evaluateCents(payment);
    const loanCurrentPayment = current.trim() ? evaluateCents(current) : null;
    if (loanRate === null) return setInvalid("Enter the rate as a percentage, like 6.125.");
    if (loanPayment === null || loanPayment <= 0) return setInvalid("Enter the required monthly payment.");
    if (current.trim() && (loanCurrentPayment === null || loanCurrentPayment <= 0)) {
      return setInvalid("Enter what you pay now as an amount, or leave it blank.");
    }
    setInvalid(null);
    save.mutate({ loanRate, loanPayment, loanCurrentPayment }, { onSuccess: props.onClose });
  }

  return (
    <Dialog
      title="Loan details"
      submitLabel="Save"
      onClose={props.onClose}
      onSubmit={submit}
      pending={save.isPending}
      error={invalid ?? save.error?.message}
    >
      <label className="field">
        <span>Interest rate (% per year)</span>
        <input inputMode="decimal" value={rate} onChange={(e) => setRate(e.target.value)} placeholder="6.125" data-autofocus />
      </label>
      <label className="field">
        <span>Required monthly payment</span>
        <AmountInput value={payment} onChange={setPayment} placeholder="0.00" />
        <small className="muted">Principal and interest only. Leave out taxes, insurance and other escrow.</small>
      </label>
      <label className="field">
        <span>What you pay now (optional)</span>
        <AmountInput value={current} onChange={setCurrent} placeholder="0.00" />
        <small className="muted">
          Principal and interest, including any extra. Leave blank to work it out from recent payments.
        </small>
      </label>
    </Dialog>
  );
}

const payoffMonth = (p: Payoff | null, month: string) =>
  p === null ? "Never" : p.months === 0 ? "Now" : formatMonth(addMonths(month, p.months));

/** What the what-if saves against another payment, in words. */
export function describeSavings(base: Payoff | null, whatIf: Payoff | null): { time: string; interest: string } {
  if (!whatIf) return { time: "Never pays off", interest: "The payment is too low" };
  if (!base) return { time: "Pays off", interest: "The other payment never would" };
  const months = base.months - whatIf.months;
  const interest = base.interest - whatIf.interest;
  return {
    time: months === 0 ? "Same payoff date" : `${formatMonthCount(Math.abs(months))} ${months > 0 ? "sooner" : "later"}`,
    interest:
      interest === 0
        ? "Same interest"
        : `${formatCents(Math.abs(interest))} ${interest > 0 ? "less" : "more"} interest`,
  };
}

function Savings(props: { label: string; base: Payoff | null; whatIf: Payoff | null }) {
  const { time, interest } = describeSavings(props.base, props.whatIf);
  return (
    <div className="stat-tile">
      <span className="muted">{props.label}</span>
      <strong>{time}</strong>
      <span>{interest}</span>
    </div>
  );
}

function Calculator(props: { account: Account; rate: number; required: number; transactions: Transaction[] }) {
  const { account, rate, required } = props;
  const now = today();
  const month = now.slice(0, 7);
  const owed = -account.balanceToday;
  const estimate = estimateLoanPayment(props.transactions, rate, now);
  const current = account.loanCurrentPayment ?? estimate?.payment ?? required;

  // Blank until changed, so the what-if starts from what's paid now.
  const [paymentText, setPaymentText] = useState<string | null>(null);
  const [extraText, setExtraText] = useState("");
  const payment = paymentText === null ? current : evaluateCents(paymentText);
  const extra = extraText.trim() ? evaluateCents(extraText) : 0;
  const valid = payment !== null && payment > 0 && extra !== null && extra >= 0;

  const normal = projectPayoff({ owed, rate, payment: required });
  const paying = projectPayoff({ owed, rate, payment: current });
  const whatIf = valid ? projectPayoff({ owed, rate, payment, extra }) : null;
  const columns = [
    { label: "Normal payoff", payment: required, extra: 0, payoff: normal },
    { label: "What you pay now", payment: current, extra: 0, payoff: paying },
    ...(valid ? [{ label: "What if", payment, extra, payoff: whatIf }] : []),
  ];
  const interestNow = monthlyInterest(owed, rate);

  const sliderMin = Math.floor(Math.min(required, current) / SLIDER_STEP) * SLIDER_STEP;
  const sliderMax = Math.ceil((Math.max(required, current) * 3) / SLIDER_STEP) * SLIDER_STEP;

  return (
    <>
      {estimate?.interestMissing && (
        <p className="notice">
          Recent payments went entirely to this loan with no interest recorded, so its balance here may be lower than
          what you owe. Check {formatCents(owed)} against your latest statement.
        </p>
      )}
      <section className="card wide">
        <h2>What if you paid…</h2>
        <div className="payoff-inputs">
          <label className="field">
            <span>Each month</span>
            <AmountInput value={paymentText ?? centsToInput(current)} onChange={setPaymentText} />
          </label>
          <label className="field">
            <span>One-time extra, paid now</span>
            <AmountInput value={extraText} onChange={setExtraText} placeholder="0.00" />
          </label>
          {(paymentText !== null || extraText !== "") && (
            <button
              className="btn"
              onClick={() => {
                setPaymentText(null);
                setExtraText("");
              }}
            >
              Reset
            </button>
          )}
        </div>
        <input
          type="range"
          aria-label="Monthly payment"
          aria-valuetext={payment === null ? undefined : formatCents(payment)}
          min={sliderMin}
          max={sliderMax}
          step={SLIDER_STEP}
          value={Math.min(sliderMax, Math.max(sliderMin, payment ?? current))}
          onChange={(e) => setPaymentText(centsToInput(Math.max(1, Number(e.target.value))))}
        />
        {!valid && (
          <p className="error-text" role="alert">
            Enter a monthly payment above zero, and an extra payment of zero or more.
          </p>
        )}
        {valid && payment < required && (
          <p className="notice">This is less than the required payment of {formatCents(required)}.</p>
        )}
        {valid && extra > owed && (
          <p className="notice">The extra payment is more than the {formatCents(owed)} you owe.</p>
        )}
        {valid && (
          <div className="kpi-row" aria-live="polite">
            <Savings label="Compared with normal payoff" base={normal} whatIf={whatIf} />
            <Savings label="Compared with what you pay now" base={paying} whatIf={whatIf} />
          </div>
        )}
      </section>

      <section className="card wide">
        <h2>Payoff comparison</h2>
        <table className="data-table">
          <thead>
            <tr>
              <th scope="col" aria-label="Measure" />
              {columns.map((c) => (
                <th key={c.label} scope="col" className="amount">
                  {c.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">Monthly payment</th>
              {columns.map((c) => (
                <td key={c.label} className="amount">
                  {formatCents(c.payment)}
                </td>
              ))}
            </tr>
            <tr>
              <th scope="row">One-time extra</th>
              {columns.map((c) => (
                <td key={c.label} className="amount">
                  {c.extra ? formatCents(c.extra) : "–"}
                </td>
              ))}
            </tr>
            <tr>
              <th scope="row">Paid off</th>
              {columns.map((c) => (
                <td key={c.label} className="amount">
                  <strong>{payoffMonth(c.payoff, month)}</strong>
                </td>
              ))}
            </tr>
            <tr>
              <th scope="row">Time left</th>
              {columns.map((c) => (
                <td key={c.label} className="amount">
                  {c.payoff ? formatMonthCount(c.payoff.months) : "–"}
                </td>
              ))}
            </tr>
            <tr>
              <th scope="row">Interest still to pay</th>
              {columns.map((c) => (
                <td key={c.label} className="amount">
                  <strong>{c.payoff ? formatCents(c.payoff.interest) : "–"}</strong>
                </td>
              ))}
            </tr>
          </tbody>
        </table>
        {columns.some((c) => !c.payoff) && (
          <p className="muted small">
            “Never” means the payment is too low to pay the loan off. Interest is about {formatCents(interestNow)} this
            month.
          </p>
        )}
        <p className="muted small">
          {account.loanCurrentPayment !== null
            ? "What you pay now is the amount you entered."
            : estimate
              ? "What you pay now is estimated from recent payments. Edit the loan details to set it yourself."
              : "There are no recent payments in the register, so what you pay now is the required payment."}
        </p>
        <PayoffChart
          month={month}
          normal={normal}
          current={paying}
          whatIf={whatIf}
        />
        <p className="muted small">
          Starts from today’s balance and assumes a fixed rate with interest added monthly. Your lender’s figures may
          differ slightly.
        </p>
      </section>
    </>
  );
}

/** A loan's payoff date and interest: as required, as paid now, and with a different payment. */
export function LoanPayoff(props: { account: Account; transactions: Transaction[] }) {
  const { account } = props;
  const [editing, setEditing] = useState(false);
  const owed = -account.balanceToday;
  const ready = account.loanRate !== null && account.loanPayment !== null;

  return (
    <div className="page-body payoff">
      <section className="card wide">
        <div className="card-head">
          <h2>Loan details</h2>
          <button className={ready ? "btn" : "btn btn-primary"} onClick={() => setEditing(true)}>
            {ready ? "Edit" : "Add loan details"}
          </button>
        </div>
        {ready ? (
          <p>
            {formatCents(Math.max(0, owed))} owed at {rateToInput(account.loanRate!)}%, with a required payment of{" "}
            {formatCents(account.loanPayment!)} a month.
          </p>
        ) : (
          <p className="muted">
            Add the interest rate and required payment to see when this loan will be paid off, and what paying more
            would save.
          </p>
        )}
      </section>
      {ready && owed <= 0 && (
        <section className="card wide">
          <p>
            Nothing is owed on this loan.
            {owed < 0 && " Its balance is above zero; money you owe should show as a negative balance."}
          </p>
        </section>
      )}
      {ready && owed > 0 && (
        <Calculator
          account={account}
          rate={account.loanRate!}
          required={account.loanPayment!}
          transactions={props.transactions}
        />
      )}
      {editing && <LoanTermsDialog account={account} onClose={() => setEditing(false)} />}
    </div>
  );
}

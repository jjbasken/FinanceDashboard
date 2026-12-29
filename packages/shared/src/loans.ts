import { addMonths, monthOf } from "./budget";
import type { Transaction } from "./ledger";

/** Loan rates are stored as integer millionths, so 6.125% is 61250. */
export const RATE_SCALE = 1_000_000;

/** Longest payoff worked out; a slower one is "too-long". */
export const MAX_PAYOFF_MONTHS = 1200;

/** A balance under this share of the payment is always collected with the final payment. */
const FINAL_LEFTOVER = 0.02;
/** The most, as a share of the payment, that rounding can leave to collect with the final payment. */
const MAX_ROUNDING_LEFTOVER = 0.25;

/** Parse a yearly rate typed as a percentage ("6.125", "6.125%") into millionths, or null. */
export function parseRate(input: string): number | null {
  const typed = input.trim();
  const text = typed.endsWith("%") ? typed.slice(0, -1).trimEnd() : typed;
  const m = /^(\d{1,3})?(?:\.(\d{0,4}))?$/.exec(text);
  if (!m || (!m[1] && !m[2])) return null;
  const rate = Number(m[1] ?? 0) * 10_000 + Number((m[2] ?? "").padEnd(4, "0"));
  return rate <= RATE_SCALE ? rate : null;
}

/** A stored rate as an editable percentage, e.g. 61250 -> "6.125". */
export const rateToInput = (rate: number) => String(rate / 10_000);

/** One month's interest on a balance, rounded to the cent. */
export const monthlyInterest = (balance: number, rate: number) => Math.round((balance * rate) / (12 * RATE_SCALE));

export interface Payoff {
  /** Monthly payments until the loan is paid off; 0 when there's nothing left to pay monthly. */
  months: number;
  /** Interest paid from today until payoff, in cents. */
  interest: number;
  /**
   * The last monthly payment, in cents. Usually less than the others, but a small leftover that
   * would otherwise need another month is added to it.
   */
  finalPayment: number;
  /** What's owed today (after any extra payment), then after each monthly payment, in cents. */
  balances: number[];
}

/** Why there's no payoff: the payment doesn't cover the interest, or it takes over MAX_PAYOFF_MONTHS. */
export type NoPayoff = "never" | "too-long";

/**
 * Pay a fixed-rate loan down from what's owed today. An extra payment comes off the balance right
 * away; after that, each month adds interest and then takes the payment.
 */
export function projectPayoff(loan: { owed: number; rate: number; payment: number; extra?: number }): Payoff | NoPayoff {
  let balance = Math.max(0, loan.owed - Math.max(0, loan.extra ?? 0));
  const balances = [balance];
  let interest = 0;
  let finalPayment = 0;
  let rounding = 0;
  while (balance > 0) {
    const charge = monthlyInterest(balance, loan.rate);
    if (loan.payment <= charge) return "never";
    if (balances.length > MAX_PAYOFF_MONTHS) return "too-long";
    interest += charge;
    const due = balance + charge;
    balance = Math.max(0, due - loan.payment);
    // The payment and each month's interest are rounded to a cent, and that error grows with
    // interest to a few dollars. Lenders collect it with the final payment instead of adding a month.
    // FINAL_LEFTOVER covers the error already in the balance of a loan that's partly paid down.
    rounding = rounding * (1 + loan.rate / (12 * RATE_SCALE)) + 1;
    const leftover = Math.min(rounding, loan.payment * MAX_ROUNDING_LEFTOVER);
    if (balance <= Math.max(leftover, loan.payment * FINAL_LEFTOVER)) balance = 0;
    if (balance === 0) finalPayment = due;
    balances.push(balance);
  }
  return { months: balances.length - 1, interest, finalPayment, balances };
}

/** "4 years 2 months", "1 month", "0 months". */
export function formatMonthCount(months: number): string {
  const years = Math.floor(months / 12);
  const rest = months % 12;
  const part = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;
  return [years && part(years, "year"), (rest || !years) && part(rest, "month")].filter(Boolean).join(" ");
}

type LoanRow = Pick<Transaction, "date" | "amount" | "fromSplit" | "runningBalance">;

export interface PaymentEstimate {
  /** The usual monthly principal and interest, in cents. */
  payment: number;
  /**
   * Whole payments were recorded against the loan with no interest anywhere, so its balance is
   * probably lower than what the lender says is owed.
   */
  interestMissing: boolean;
}

/**
 * The usual monthly payment, worked out from the loan's register: the median of the last three
 * months with a payment, looking back six months and leaving out the unfinished current month
 * (unless it's the only one). A payment recorded as a split only moves its principal to the loan,
 * so that month's interest is added back unless it's charged in the loan account; taxes and
 * insurance in the split are never counted.
 */
export function estimateLoanPayment(rows: LoanRow[], rate: number, today: string): PaymentEstimate | null {
  const current = monthOf(today);
  const oldest = addMonths(current, -6);
  const recent = rows.filter((r) => r.date <= today && monthOf(r.date) >= oldest);
  const byMonth = new Map<string, LoanRow[]>();
  for (const r of recent.filter((x) => x.amount > 0)) {
    const month = monthOf(r.date);
    byMonth.set(month, [...(byMonth.get(month) ?? []), r]);
  }
  let months = [...byMonth.keys()].sort();
  if (months.length > 1) months = months.filter((m) => m !== current);
  months = months.slice(-3);
  if (months.length === 0) return null;

  // Some people enter the lender's interest in the loan account itself, as money owed. Only amounts
  // near a month's interest count, so fees, corrections and the opening balance aren't mistaken for it.
  const chargesInterest = (month: string) => {
    const charges = recent
      .filter((r) => r.amount < 0 && monthOf(r.date) === month)
      .map((r) => ({ amount: -r.amount, expected: monthlyInterest(Math.max(0, r.amount - r.runningBalance), rate) }))
      .filter((c) => c.amount <= c.expected * 1.5);
    const total = charges.reduce((sum, c) => sum + c.amount, 0);
    return charges.length > 0 && total >= charges[0]!.expected * 0.5;
  };
  const totals = months
    .map((m) => {
      const payments = byMonth.get(m)!;
      const paid = payments.reduce((sum, r) => sum + r.amount, 0);
      if (chargesInterest(m) || !payments.some((r) => r.fromSplit)) return paid;
      // What was owed before the month's first payment, whichever order the rows are in.
      const owedBefore = Math.max(0, ...payments.map((r) => r.amount - r.runningBalance));
      return paid + monthlyInterest(owedBefore, rate);
    })
    .sort((a, b) => a - b);
  // With two months, the lower one: the other may include a one-off extra.
  const payment = totals[(totals.length - 1) >> 1]!;

  // Judge across the months, so one extra principal payment or one fee doesn't decide it.
  const share = (test: (month: string) => boolean) => months.filter(test).length / months.length;
  const wholePayments = share((m) => !byMonth.get(m)!.some((r) => r.fromSplit)) > 0.5;
  return { payment, interestMissing: rate > 0 && wholePayments && share(chargesInterest) < 0.5 };
}

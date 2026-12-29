import { describe, expect, test } from "bun:test";
import { estimateLoanPayment, formatMonthCount, monthlyInterest, parseRate, projectPayoff, rateToInput, type Payoff } from "./loans";

describe("rates", () => {
  test("parse percentages exactly, and refuse anything else", () => {
    expect(parseRate("6.125")).toBe(61250);
    expect(parseRate(" 6.5 % ")).toBe(65000);
    expect(parseRate("0")).toBe(0);
    expect(parseRate(".5")).toBe(5000);
    expect(parseRate("100")).toBe(1_000_000);
    for (const bad of ["", ".", "%", "-1", "abc", "6.12345", "100.1", "6,5", "6%%", `6${" ".repeat(100_000)}x`]) expect(parseRate(bad)).toBeNull();
    expect(rateToInput(61250)).toBe("6.125");
  });
});

/** A projection that must pay off. */
function payoff(loan: Parameters<typeof projectPayoff>[0]): Payoff {
  const p = projectPayoff(loan);
  if (typeof p === "string") throw new Error(`Expected a payoff, got "${p}"`);
  return p;
}

describe("projectPayoff", () => {
  test("a standard 30-year mortgage pays off on schedule", () => {
    // $300,000 at 6% for 30 years: the textbook payment is $1,798.65, with $347,514.57 interest.
    const p = payoff({ owed: 30_000_000, rate: 60_000, payment: 179_865 });
    expect(p.months).toBe(360);
    expect(Math.abs(p.interest - 34_751_457)).toBeLessThan(1000);
    expect(p.balances[1]).toBe(30_000_000 + 150_000 - 179_865);
    expect(p.balances.at(-1)).toBe(0);
  });

  test("rounding the payment to a cent never adds a month", () => {
    for (const [owed, rate, payment, months] of [
      [10_000_000, 88_750, 79_564, 360],
      [1_000_000, 88_750, 7_956, 360],
      [2_000_000, 120_000, 20_572, 360],
      [500_000, 0, 2_083, 240],
    ] as const) {
      expect(payoff({ owed, rate, payment }).months).toBe(months);
    }
  });

  test("a small loan, worked by hand", () => {
    // $1,000 at 12%: interest 10.00, 5.10, 0.15 -> the third payment is the remainder.
    const p = payoff({ owed: 100_000, rate: 120_000, payment: 50_000 });
    expect(p.balances).toEqual([100_000, 51_000, 1_510, 0]);
    expect(p).toMatchObject({ months: 3, interest: 1_000 + 510 + 15 });
  });

  test("a standard loan that's partly paid down finishes on time too", () => {
    expect(payoff({ owed: 16_027_385, rate: 58_750, payment: 124_400 }).months).toBe(204);
    expect(payoff({ owed: 295_446, rate: 90_000, payment: 34_068 }).months).toBe(9);
  });

  test("paying more each month, or once, saves time and interest", () => {
    const loan = { owed: 30_000_000, rate: 60_000 };
    const base = payoff({ ...loan, payment: 179_865 });
    const more = payoff({ ...loan, payment: 209_865 });
    const once = payoff({ ...loan, payment: 179_865, extra: 1_000_000 });
    for (const p of [more, once]) {
      expect(p.months).toBeLessThan(base.months);
      expect(p.interest).toBeLessThan(base.interest);
    }
    expect(once.balances[0]).toBe(29_000_000);
  });

  test("no interest: the balance divided by the payment", () => {
    expect(projectPayoff({ owed: 120_000, rate: 0, payment: 10_000 })).toMatchObject({ months: 12, interest: 0 });
  });

  test("a payment that doesn't cover the interest never pays off", () => {
    expect(monthlyInterest(30_000_000, 60_000)).toBe(150_000);
    expect(projectPayoff({ owed: 30_000_000, rate: 60_000, payment: 150_000 })).toBe("never");
    expect(projectPayoff({ owed: 30_000_000, rate: 60_000, payment: 0 })).toBe("never");
  });

  test("a payment that covers the interest but takes over 100 years isn't never", () => {
    expect(projectPayoff({ owed: 30_000_000, rate: 60_000, payment: 150_100 })).toBe("too-long");
    expect(projectPayoff({ owed: 1_201, rate: 0, payment: 1 })).toBe("too-long");
    expect(payoff({ owed: 1_200, rate: 0, payment: 1 }).months).toBe(1200);
  });

  test("the final payment is what's really left, including a small leftover folded into it", () => {
    expect(payoff({ owed: 101_000, rate: 0, payment: 100_000 })).toMatchObject({ months: 1, finalPayment: 101_000 });
    expect(payoff({ owed: 110_000, rate: 0, payment: 100_000 })).toMatchObject({ months: 2, finalPayment: 10_000 });
    // Everything paid adds up to what was owed plus interest.
    const p = payoff({ owed: 30_000_000, rate: 60_000, payment: 179_865 });
    expect((p.months - 1) * 179_865 + p.finalPayment).toBe(30_000_000 + p.interest);
  });

  test("nothing owed, or an extra payment that covers it all, is paid off now", () => {
    const done = { months: 0, interest: 0, finalPayment: 0, balances: [0] };
    expect(projectPayoff({ owed: 0, rate: 60_000, payment: 100 })).toEqual(done);
    expect(projectPayoff({ owed: 5_000, rate: 60_000, payment: 100, extra: 9_000 })).toEqual(done);
  });
});

test("formatMonthCount", () => {
  expect([0, 1, 12, 14, 25].map(formatMonthCount)).toEqual([
    "0 months",
    "1 month",
    "1 year",
    "1 year 2 months",
    "2 years 1 month",
  ]);
});

describe("estimateLoanPayment", () => {
  const today = "2026-12-29";
  const row = (date: string, amount: number, runningBalance: number, fromSplit = false) => ({
    date,
    amount,
    runningBalance,
    fromSplit,
  });

  test("split payments get the month's interest added back", () => {
    // $1,000.00 principal on $200,000 at 6%: $1,000.00 interest, so a $2,000 payment.
    const rows = [
      row("2026-01-01", -20_000_000, -20_000_000),
      row("2026-11-01", 100_000, -19_900_000, true),
    ];
    expect(estimateLoanPayment(rows, 60_000, today)).toEqual({ payment: 200_000, interestMissing: false });
  });

  test("whole payments are used as they are, and flagged when no interest is recorded", () => {
    const payments = [row("2026-10-01", 200_000, -9_800_000), row("2026-11-01", 200_000, -9_600_000)];
    expect(estimateLoanPayment(payments, 60_000, today)).toEqual({ payment: 200_000, interestMissing: true });
    // The interest is its own entry in the loan account: the balance is right.
    const charged = [...payments, row("2026-11-02", -48_000, -9_648_000)];
    expect(estimateLoanPayment(charged, 60_000, today)!.interestMissing).toBe(false);
    expect(estimateLoanPayment(payments, 0, today)!.interestMissing).toBe(false);
  });

  test("interest charged in the loan account isn't added again to split payments", () => {
    const rows = ["09", "10", "11"].flatMap((m, i) => [
      row(`2026-${m}-01`, -100_000, -20_100_000 + i * 100_000),
      row(`2026-${m}-05`, 200_000, -19_900_000 + i * 100_000, true),
    ]);
    expect(estimateLoanPayment(rows, 60_000, today)).toEqual({ payment: 200_000, interestMissing: false });
  });

  test("an account opened the same month as a split payment isn't mistaken for an interest charge", () => {
    const rows = [row("2026-11-01", -20_000_000, -20_000_000), row("2026-11-05", 100_000, -19_900_000, true)];
    expect(estimateLoanPayment(rows, 60_000, today)!.payment).toBe(200_000);
  });

  test("fees, corrections and late opening balances aren't mistaken for interest", () => {
    const splits = ["09", "10", "11"].map((m, i) => row(`2026-${m}-05`, 100_000, -19_900_000 + i * 100_000, true));
    const usual = estimateLoanPayment(splits, 60_000, today)!.payment;
    expect(usual).toBe(199_500);
    for (const other of [
      row("2026-10-10", -2_500, -19_802_500),
      row("2026-12-10", -1, -19_700_001),
      row("2026-09-20", -20_000_000, -19_900_000),
    ]) {
      expect(estimateLoanPayment([...splits, other], 60_000, today)!.payment).toBe(usual);
    }
  });

  test("an extra alone in its month isn't flagged when other payments are split", () => {
    const rows = [
      row("2026-10-01", 100_000, -19_900_000, true),
      row("2026-10-31", 100_500, -19_799_500, true),
      row("2026-11-15", 50_000, -19_749_500),
    ];
    expect(estimateLoanPayment(rows, 60_000, today)!.interestMissing).toBe(false);
  });

  test("extra principal sent on top of split payments isn't flagged, in either row order", () => {
    const rows = [
      row("2026-11-01", 100_000, -19_900_000, true),
      row("2026-11-15", 10_000_000, -9_900_000),
    ];
    const expected = { payment: 10_200_000, interestMissing: false };
    expect(estimateLoanPayment(rows, 60_000, today)).toEqual(expected);
    expect(estimateLoanPayment([...rows].reverse(), 60_000, today)).toEqual(expected);
  });

  test("whole payments are flagged despite one split month or one fee", () => {
    const whole = [row("2026-10-01", 20_000, -480_000), row("2026-11-01", 20_000, -460_000)];
    const split = row("2026-09-01", 17_500, -500_000, true);
    expect(estimateLoanPayment([split, ...whole], 60_000, today)!.interestMissing).toBe(true);
    const fee = [row("2026-09-01", 20_000, -500_000), ...whole, row("2026-11-20", -2_500, -462_500)];
    expect(estimateLoanPayment(fee, 60_000, today)!.interestMissing).toBe(true);
  });

  test("with two months, a one-off extra in one of them is left out", () => {
    const rows = [row("2026-10-01", 200_000, -9_000_000), row("2026-11-01", 1_200_000, -7_800_000)];
    expect(estimateLoanPayment(rows, 0, today)!.payment).toBe(200_000);
  });

  test("one-off extras don't skew it, and several payments in a month add up", () => {
    const rows = [
      row("2026-09-01", 100_000, -900_000),
      row("2026-10-01", 100_000, -800_000),
      row("2026-10-20", 500_000, -300_000),
      row("2026-11-01", 50_000, -250_000),
      row("2026-11-15", 50_000, -200_000),
    ];
    expect(estimateLoanPayment(rows, 0, today)!.payment).toBe(100_000);
  });

  test("the current month counts only when it's all there is; old and future payments don't", () => {
    expect(estimateLoanPayment([row("2026-11-01", 100, -900), row("2026-12-01", 40, -860)], 0, today)!.payment).toBe(100);
    expect(estimateLoanPayment([row("2026-12-01", 40, -860)], 0, today)!.payment).toBe(40);
    expect(estimateLoanPayment([row("2026-01-01", 100, -900), row("2026-12-30", 100, -800)], 0, today)).toBeNull();
    expect(estimateLoanPayment([], 0, today)).toBeNull();
  });
});

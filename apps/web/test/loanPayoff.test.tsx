import { expect, test } from "bun:test";
import type { Account, Transaction } from "@fd/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describeSavings, LoanPayoff } from "../src/components/LoanPayoff";
import { today } from "../src/ledger";
import { formatValue } from "../src/pages/AdminPage";

const loan = (patch: Partial<Account>) =>
  ({
    id: 1,
    type: "loan",
    balance: -120_000,
    balanceToday: -120_000,
    loanRate: 0,
    loanPayment: 10_000,
    loanCurrentPayment: 20_000,
    ...patch,
  }) as Account;

const render = (account: Account, transactions: Transaction[] = []) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <LoanPayoff account={account} transactions={transactions} />
    </QueryClientProvider>,
  );

test("asks for the loan's details before calculating", () => {
  const html = render(loan({ loanRate: null, loanPayment: null, loanCurrentPayment: null }));
  expect(html).toContain("Add loan details");
  expect(html).not.toContain("Payoff comparison");
});

test("compares the required payment with what's paid now; the what-if starts from now", () => {
  const html = render(loan({}));
  expect(html).toContain("1 year");
  expect(html).toContain("6 months sooner");
  expect(html).toContain("Same payoff date");
});

test("a required payment below the interest shows as never paying off", () => {
  const html = render(loan({ loanRate: 500_000, loanPayment: 4_000 }));
  expect(html).toContain("Never");
  expect(html).toContain("doesn’t exceed the monthly interest");
});

test("a payment equal to monthly interest never reduces principal", () => {
  const html = render(loan({ balanceToday: -30_000_000, loanRate: 60_000, loanPayment: 150_000, loanCurrentPayment: 150_000 }));
  expect(html).toContain("Never pays off");
  expect(html).toContain("doesn’t exceed the monthly interest");
});

test("a long zero-interest loan explains the projection limit", () => {
  const html = render(loan({ balanceToday: -15_000_000, loanRate: 0, loanPayment: 10_000, loanCurrentPayment: 10_000 }));
  expect(html).toContain("Takes over 100 years");
  expect(html).toContain("Interest savings aren’t calculated beyond 100 years");
});

test("a paid-off loan has nothing to calculate", () => {
  expect(render(loan({ balanceToday: 0 }))).toContain("Nothing is owed");
  expect(render(loan({ balanceToday: 500 }))).toContain("negative balance");
});

test("a zero or positive balance still warns when interest is missing", () => {
  const paid = { date: today(), amount: 100_000, fromSplit: false, runningBalance: 0 } as Transaction;
  for (const balanceToday of [0, 500]) {
    const html = render(loan({ balanceToday, loanRate: 120_000 }), [paid]);
    expect(html).toContain("no interest recorded");
    expect(html).toContain("may still owe");
    expect(html).not.toContain("Nothing is owed");
  }
});

test("the final payment is shown when it's more than the monthly one", () => {
  expect(render(loan({ balanceToday: -101_000, loanPayment: 100_000 }))).toContain("$1,010.00</td>");
});

test("over 100 years isn't shown as never", () => {
  const html = render(loan({ balanceToday: -30_000_000, loanRate: 60_000, loanPayment: 150_100, loanCurrentPayment: 200_000 }));
  expect(html).toContain("Over 100 years");
  expect(html).not.toContain("Never");
});

test("describeSavings covers sooner, later and never", () => {
  const p = (months: number, interest: number) => ({ months, interest, finalPayment: 0, balances: [] });
  expect(describeSavings(p(14, 5_000), p(12, 4_000))).toEqual({ time: "2 months sooner", interest: "$10.00 less interest" });
  expect(describeSavings(p(12, 4_000), p(14, 5_000))).toEqual({ time: "2 months later", interest: "$10.00 more interest" });
  expect(describeSavings("never", p(12, 0)).time).toBe("Pays off");
  expect(describeSavings(p(12, 0), "never").time).toBe("Never pays off");
  expect(describeSavings("too-long", p(12, 0)).interest).toBe("The other payment takes over 100 years");
  expect(describeSavings(p(12, 0), "too-long").time).toBe("Takes over 100 years");
});

test("the activity log shows loan details readably", () => {
  expect(formatValue("loanRate", 61_250)).toBe("6.125%");
  expect(formatValue("loanPayment", 182_283)).toBe("$1,822.83");
  expect(formatValue("loanCurrentPayment", null)).toBe("—");
});

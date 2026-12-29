import { expect, test } from "bun:test";
import type { Account, Transaction } from "@fd/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describeSavings, LoanPayoff } from "../src/components/LoanPayoff";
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
  expect(html).toContain("too low to pay the loan off");
});

test("a paid-off loan has nothing to calculate", () => {
  expect(render(loan({ balanceToday: 0 }))).toContain("Nothing is owed");
  expect(render(loan({ balanceToday: 500 }))).toContain("negative balance");
});

test("describeSavings covers sooner, later and never", () => {
  const p = (months: number, interest: number) => ({ months, interest, balances: [] });
  expect(describeSavings(p(14, 5_000), p(12, 4_000))).toEqual({ time: "2 months sooner", interest: "$10.00 less interest" });
  expect(describeSavings(p(12, 4_000), p(14, 5_000))).toEqual({ time: "2 months later", interest: "$10.00 more interest" });
  expect(describeSavings(null, p(12, 0)).time).toBe("Pays off");
  expect(describeSavings(p(12, 0), null).time).toBe("Never pays off");
});

test("the activity log shows loan details readably", () => {
  expect(formatValue("loanRate", 61_250)).toBe("6.125%");
  expect(formatValue("loanPayment", 182_283)).toBe("$1,822.83");
  expect(formatValue("loanCurrentPayment", null)).toBe("—");
});

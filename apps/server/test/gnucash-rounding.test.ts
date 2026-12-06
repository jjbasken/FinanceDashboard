import { expect, test } from "bun:test";
import { readGnucashCsv } from "../src/importers/gnucash/csv";
import { inexactMicros, rationalToMicros, settleShareRounding, type GncBook } from "../src/importers/gnucash/read";

/** A book with one split per transaction in account "fund", from exact num/den quantities. */
function book(quantities: [number, number][]): GncBook {
  return {
    currency: "USD",
    accounts: [],
    prices: [],
    transactions: quantities.map(([num, den], i) => ({
      guid: `t${i}`,
      date: `2026-01-0${i + 1}`,
      num: "",
      description: "",
      notes: "",
      currency: "USD",
      splits: [
        {
          guid: `s${i}`,
          accountGuid: "fund",
          memo: "",
          reconcile: "n",
          value: 0,
          quantity: 0,
          shares: rationalToMicros(num, den),
          exactShares: inexactMicros(num, den),
        },
      ],
    })),
  };
}

const shares = (b: GncBook) => b.transactions.map((t) => t.splits[0]!.shares);
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

test("a holding GnuCash has sold out of imports as exactly zero shares", () => {
  // A third of a share bought three times, then the whole share sold: rounded one by one,
  // 333,333 × 3 − 1,000,000 leaves −1 micro-share.
  const thirds: [number, number][] = [
    [1, 3],
    [1, 3],
    [1, 3],
    [-1, 1],
  ];
  expect(sum(shares(book(thirds)))).toBe(-1);

  const settled = settleShareRounding(book(thirds));
  expect(shares(settled)).toEqual([333_333, 333_334, 333_333, -1_000_000]);
  expect(sum(shares(settled))).toBe(0);
  expect(settled.transactions.every((t) => t.splits.every((s) => !("exactShares" in s)))).toBe(true);
});

test("books without rounding are left as they are", () => {
  const b = book([
    [5, 2],
    [-1, 4],
  ]);
  expect(b.transactions.some((t) => t.splits.some((s) => s.exactShares))).toBe(false);
  expect(shares(settleShareRounding(b))).toEqual([2_500_000, -250_000]);
});

test("CSV quantities with more than six decimals settle to zero too", () => {
  const header =
    "Date,Transaction ID,Number,Description,Notes,Commodity/Currency,Void Reason,Action,Memo,Full Account Name,Account Name,Amount With Sym,Amount Num.,Value With Sym,Value Num.,Reconcile,Reconcile Date,Rate/Price";
  const id = (n: number) => n.toString(16).padStart(32, "0");
  const row = (date: string, tx: number, account: string, amount: string, value: string) =>
    [date, id(tx), "", "Trade", "", "CURRENCY::USD", "", "", "", account, account.split(":").at(-1), amount, amount, value, value, "n", "", "1"].join(",");
  const fund = "Investments:IRA:Fund";
  const cash = "Investments:IRA";
  const csv = [
    header,
    row("01/02/2026", 1, cash, "-10.00", "-10.00"),
    row("01/02/2026", 1, fund, "0.3333333", "10.00"),
    row("01/03/2026", 2, cash, "-10.00", "-10.00"),
    row("01/03/2026", 2, fund, "0.3333333", "10.00"),
    row("01/04/2026", 3, cash, "20.00", "20.00"),
    row("01/04/2026", 3, fund, "-0.6666666", "-20.00"),
  ].join("\n");
  const b = readGnucashCsv(csv);
  const fundShares = b.transactions.flatMap((t) => t.splits).filter((s) => s.shares && Math.abs(s.shares) < 1_000_000);
  // Rounded one by one: 333,333 + 333,333 − 666,667 = −1.
  expect(sum(fundShares.map((s) => s.shares))).toBe(0);
});

import { expect, test } from "bun:test";
import { parseReceipt, receiptFields } from "../src/receipt";
import { blankDraft, buildBody } from "../src/components/registerModel";
import type { Account, Payee } from "@fd/shared";

test("extracts purchase fields without using subtotal, tax or cash", () => {
  expect(parseReceipt("CUSTOMER COPY\nCorner Market\n12/18/26 14:23\nSUB TOTAL 10.00\nTax 0.87\nTOTAL $10.87\nCASH 20.00\nCHANGE 9.13"))
    .toEqual({ merchant: "Corner Market", date: "2026-12-18", total: "10.87" });
});

test("prefers the final amount paid and accepts a wrapped total", () => {
  expect(parseReceipt("Cafe\n2024-02-29\nTotal 980.00\nGrand Total:\n$1,120.00\nBalance Due 0.00"))
    .toEqual({ merchant: "Cafe", date: "2024-02-29", total: "1120.00" });
});

test("leaves invalid dates and unsupported amounts blank", () => {
  for (const line of ["Subtotal 9.10", "TOTAL TAX 0.50", "TOTAL -5.00", "Total 5O.00", "Cash 50.00"]) {
    const result = parseReceipt("02/29/2025\n" + line);
    expect(result.date).toBeUndefined();
    expect(result.total).toBeUndefined();
    expect(result.merchant).toBeUndefined();
  }
});


test("matches an existing merchant and saves a purchase as an expense", () => {
  const account = { onBudget: true } as Account;
  const payee = { id: 7, name: "Corner Market", lastCategoryId: 12 } as Payee;
  const lookups = { account, payeeById: new Map([[7, payee]]) };
  const receipt = parseReceipt("CORNER MARKET\n12/18/26\nTotal $10.87");
  const draft = blankDraft("2026-12-19");
  const { patch } = receiptFields(receipt, draft, draft.date, lookups);
  expect(buildBody({ ...draft, ...patch }).body).toMatchObject({
    amount: -1087, date: "2026-12-18", payeeId: 7, categoryId: 12,
  });
  const edited = { ...draft, payment: "2.75", date: "2026-12-12", payeeName: "Other", categoryId: 2 };
  expect(receiptFields(receipt, edited, draft.date, lookups).patch).toEqual({});
});

import { expect, test } from "bun:test";
import { parseReceipt, receiptFields } from "../src/receipt";
import { blankDraft, buildBody, needsEntryAmount } from "../src/components/registerModel";
import type { Account, Payee } from "@fd/shared";

test("extracts purchase fields without using subtotal, tax or cash", () => {
  expect(parseReceipt("CUSTOMER COPY\nCorner Market\n12/18/26 14:23\nSUB TOTAL 10.00\nTax 0.87\nTOTAL $10.87\nCASH 20.00\nCHANGE 9.13"))
    .toEqual({ merchant: "Corner Market", date: "2026-12-18", total: "10.87" });
});

test("prefers the grand total and accepts a wrapped total", () => {
  expect(parseReceipt("Cafe\n2024-02-29\nTotal 980.00\nGrand Total:\n$1,120.00\nBalance Due 0.00"))
    .toEqual({ merchant: "Cafe", date: "2024-02-29", total: "1120.00" });
});

test("leaves invalid dates and unsupported amounts blank", () => {
  for (const line of ["Subtotal 9.10", "TOTAL TAX 0.50", "Total 5O.00", "Cash 50.00"]) {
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

test("payment, split tender and change never override a purchase total", () => {
  for (const text of [
    "Grand Total 22.00\nAmount Paid 25.00\nChange 3.00",
    "TOTAL 22.00\nGift Card 7.00\nAMOUNT PAID 15.00",
    "TOTAL PAID 25.00\nTotal 22.00",
    "Total 22.00\nBalance due 2.00",
    "Total 22.00\nBalance due -3.00",
  ]) expect(parseReceipt(text).total).toBe("22.00");
  expect(parseReceipt("Amount Paid 25.00\nChange 3.00").total).toBeUndefined();
});

const lookups = { account: { onBudget: true } as Account, payeeById: new Map<number, Payee>() };

test("flags refund receipts for confirmation and applies them as positive deposits", () => {
  for (const text of ["REFUND\nTOTAL $15.00", "Return receipt\nTotal 15.00", "Amount refunded $15.00", "REFUND:\n15.00",
    "Total -$15.00", "Total $-15.00", "Total ($15.00)", "Total 15.00-"]) {
    const receipt = parseReceipt(text);
    expect(receipt.refund).toBe(true);
    const draft = blankDraft("2026-12-19");
    const { patch } = receiptFields(receipt, draft, draft.date, lookups);
    expect(patch.payment).toBeUndefined();
    expect(buildBody({ ...draft, ...patch })).toMatchObject({ body: { amount: 1500 } });
  }
  expect(parseReceipt("Shop\nTotal 15.00\nReturn policy: 30 days\nNo refunds").refund).toBeUndefined();
});

test("a scanned merchant requires a nonzero amount even after editing", () => {
  const draft = blankDraft("2026-12-19");
  const { patch } = receiptFields(parseReceipt("Cafe\nTotal unreadable"), draft, draft.date, lookups);
  const scanned = { ...draft, ...patch };
  expect(needsEntryAmount(scanned, true)).toBe(true);
  expect(needsEntryAmount({ ...scanned, payment: "1-1" }, true)).toBe(true);
  expect(needsEntryAmount({ ...scanned, payment: "5" }, true)).toBe(false);
  expect(needsEntryAmount(scanned, false)).toBe(false);
});

function scannedBody(text: string) {
  const draft = blankDraft("2026-12-19");
  const { patch } = receiptFields(parseReceipt(text), draft, draft.date, lookups);
  return buildBody({ ...draft, ...patch });
}

test("partial refunds use the credited amount regardless of where the original sale appears", () => {
  for (const text of [
    "Grand Total 100.00\nRefund Total 15.00",
    "Refund $15.00\nGrand Total $100.00",
    "TOTAL 100.00\nPARTIAL REFUND:\n$15.00",
    "Amount refunded 15.00\nTotal 100.00",
  ]) expect(scannedBody(text)).toMatchObject({ body: { amount: 1500 } });
  expect(parseReceipt("Grand Total 100.00\nRefund amount: unreadable").total).toBeUndefined();
  expect(parseReceipt("PARTIALLY REFUNDED\nGrand Total 100.00").total).toBeUndefined();
});

test("refund status and numbered return headers trigger confirmation without matching policy text", () => {
  for (const header of ["REFUNDED", "Return #123", "Refunded receipt", "CUSTOMER RETURN", "Returned"]) {
    const text = header + "\nShop\nTOTAL $15.00";
    expect(parseReceipt(text)).toMatchObject({ refund: true, merchant: "Shop" });
    expect(scannedBody(text)).toMatchObject({ body: { amount: 1500 } });
  }
  expect(scannedBody("Shop\nTotal 40.00\nRefund amount: 0.00\nReturn policy: 30 days"))
    .toMatchObject({ body: { amount: -4000 } });
});

test("tips count once and reconcile with the final payment in cents", () => {
  for (const text of [
    "Total 10.00\nTip 2.00\nTotal Paid 12.00",
    "Total $10.00\nGratuity $2.00",
    "Total 9.95\nTip 2.05\nAmount Paid 12.00",
    "Tip 2.00\nTotal 12.00",
    "Total 10.00\nTip 2.00\nGrand Total 12.00",
    "Total 12.00\nTip 2.00\nTotal Paid 12.00",
    "Total 12.00\nSuggested tip 2.00",
  ]) expect(scannedBody(text)).toMatchObject({ body: { amount: -1200 } });
});

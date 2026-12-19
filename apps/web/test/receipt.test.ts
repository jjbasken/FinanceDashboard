import { expect, test } from "bun:test";
import { needsReceiptReview, parseReceipt, receiptFields, updateReceiptOrigins } from "../src/receipt";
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

test("partially refunded labels credit only the refund and never fall back to the sale", () => {
  for (const line of ["Partially refunded $15.00", "PARTIALLY REFUNDED:\n15.00"]) {
    expect(scannedBody("Shop\nGrand Total 100.00\n" + line)).toMatchObject({ body: { amount: 1500 } });
  }
  for (const line of ["Total Refund $1S.00", "Partially refunded: unreadable", "Refund Total 15.00\nAmount refunded 25.00"]) {
    const receipt = parseReceipt("Grand Total 100.00\n" + line);
    expect(receipt.refund).toBe(true);
    expect(receipt.total).toBeUndefined();
  }
});

test("zero, unreadable and conflicting final totals require manual entry", () => {
  for (const text of [
    "Total 20.00\nDiscount 20.00\nGrand Total 0.00",
    "Grand Total $0.00\nTotal 20.00\nAmount Paid 20.00",
    "Total 20.00\nGrand Total $O.OO",
    "Total 20.00\nTotal 10.00",
    "Total 20.00\nTotal 0.00",
  ]) {
    const draft = blankDraft("2026-12-19");
    const { patch } = receiptFields(parseReceipt("Shop\n" + text), draft, draft.date, lookups);
    expect(needsEntryAmount({ ...draft, ...patch }, true)).toBe(true);
  }
  expect(parseReceipt("Total 20.00\nBalance Due 0.00").total).toBe("20.00");
  expect(parseReceipt("Total 20.00\nTotal 20.00").total).toBe("20.00");
});

test("zero change allows tip reconciliation while real change still excludes cash tendered", () => {
  for (const change of ["Change 0.00", "CHANGE DUE: $0.00", "Change:\n0.00"]) {
    expect(scannedBody("Cafe\nTotal 10.00\nTip 2.00\nTotal Paid 12.00\n" + change))
      .toMatchObject({ body: { amount: -1200 } });
  }
  expect(parseReceipt("Amount Paid 20.00\nChange 8.00").total).toBeUndefined();
});

test("refund dates take precedence over the original sale date", () => {
  for (const text of [
    "Original purchase 11/22/26\nREFUND\n12/18/26\nTotal 15.00",
    "Purchase date: 11/22/26\nRefund date: 12/18/26\nAmount refunded 15.00",
    "Return date 2026-12-18\nOriginal date 11/22/26\nRefund total 15.00",
    "11/22/26\nREFUNDED\n12/18/26\nTotal 15.00",
  ]) expect(scannedBody(text)).toMatchObject({ body: { date: "2026-12-18", amount: 1500 } });
  expect(parseReceipt("Original purchase 11/22/26\nREFUND\nTotal 15.00").date).toBeUndefined();
});

test("a refund date by itself identifies the credit and overrides the original sale date", () => {
  for (const label of ["Refund date:", "Return date:", "Date refunded:", "Refund date:\n"]) {
    const text = "Shop\nOriginal purchase 11/22/26\n" + label + " 12/18/26\nTotal $15.00";
    const receipt = parseReceipt(text);
    expect(needsReceiptReview(receipt, blankDraft())).toBe(true);
    expect(scannedBody(text)).toMatchObject({ body: { amount: 1500, date: "2026-12-18" } });
  }
  expect(parseReceipt("Shop\nReturn by 01/18/27\n12/18/26\nTotal 15.00"))
    .toEqual({ merchant: "Shop", date: "2026-12-18", total: "15.00" });
});

test("conflicting payment amounts require a decision in either order", () => {
  for (const text of ["Total Paid 20.00\nAmount Paid 10.00", "Amount Paid 10.00\nTotal Paid 20.00"]) {
    const receipt = parseReceipt(text);
    expect(receipt.total).toBeUndefined();
    expect(receipt.conflictingPayments).toEqual(["10.00", "20.00"]);
    const d = blankDraft();
    expect(needsReceiptReview(receipt, d)).toBe(true);
    const { patch } = receiptFields(receipt, d, d.date, lookups, "30.00");
    expect(buildBody({ ...d, ...patch })).toMatchObject({ body: { amount: -3000 } });
  }
  expect(parseReceipt("Total Paid 20.00\nAmount Paid 20.00").total).toBe("20.00");
});

test("reviewed refunds replace the expense with the confirmed amount only", () => {
  const d = { ...blankDraft(), payment: "100.00" };
  for (const text of ["Grand Total 100.00\nPartially refunded $15.00", "Refund amount unreadable"]) {
    const receipt = parseReceipt(text);
    expect(needsReceiptReview(receipt, d)).toBe(true);
    expect(receiptFields(receipt, d, d.date, lookups).patch).toEqual({});
    const { patch } = receiptFields(receipt, d, d.date, lookups, "15.00");
    expect(patch).toMatchObject({ payment: "", deposit: "15.00" });
    expect(buildBody({ ...d, ...patch })).toMatchObject({ body: { amount: 1500 } });
    expect(d.payment).toBe("100.00");
  }
  expect(needsReceiptReview(parseReceipt("Total 15.00"), d)).toBe(true);
  expect(needsReceiptReview(parseReceipt("Total 15.00"), blankDraft())).toBe(false);
});

function firstScan() {
  const initial = blankDraft("2026-12-19");
  const stores = { ...lookups, payeeById: new Map([
    [1, { id: 1, name: "Shop A", lastCategoryId: 10 } as Payee],
    [2, { id: 2, name: "Shop B", lastCategoryId: 20 } as Payee],
  ]) };
  const receipt = parseReceipt("Shop A\n11/21/26\nTotal 100.00");
  const { patch } = receiptFields(receipt, initial, initial.date, stores);
  const origins = updateReceiptOrigins({}, patch, "scan");
  return { initial, stores, draft: { ...initial, ...patch }, origins };
}

test("a second receipt previews and saves the new merchant, date, category and refund", () => {
  const { initial, stores, draft, origins } = firstScan();
  const refund = parseReceipt("Shop B\n12/18/26\nRefund total 15.00");
  const preview = receiptFields(refund, draft, initial.date, stores, undefined, origins);
  expect(preview.patch).toMatchObject({ payeeId: 2, payeeName: "Shop B", date: "2026-12-18", categoryId: 20 });
  expect(draft).toMatchObject({ payeeId: 1, payment: "100.00", date: "2026-11-21", categoryId: 10 });
  const { patch } = receiptFields(refund, draft, initial.date, stores, "15.00", origins);
  expect(buildBody({ ...draft, ...patch })).toMatchObject({
    body: { amount: 1500, payeeId: 2, date: "2026-12-18", categoryId: 20 },
  });
});

test("rescanning clears stale suggestions when the new receipt lacks those details", () => {
  const { initial, stores, draft, origins } = firstScan();
  const receipt = parseReceipt("Total 12.00");
  expect(needsReceiptReview(receipt, { ...draft, payment: "" }, true)).toBe(true);
  const { patch } = receiptFields(receipt, draft, initial.date, stores, "12.00", origins);
  expect({ ...draft, ...patch }).toMatchObject({
    payeeId: null, payeeName: "", categoryId: null, date: initial.date, payment: "12.00",
  });
});

test("manual corrections survive rescans even if they match a previous value or default", () => {
  const { initial, stores, draft, origins } = firstScan();
  const corrections = { categoryId: null, date: initial.date, payeeId: 1, payeeName: "Shop A" };
  const edited = { ...draft, ...corrections };
  const manual = updateReceiptOrigins(origins, corrections, "manual");
  const second = parseReceipt("Shop B\n12/18/26\nTotal 15.00");
  const { patch } = receiptFields(second, edited, initial.date, stores, "15.00", manual);
  expect({ ...edited, ...patch }).toMatchObject({ ...corrections, payment: "15.00" });

  const keepCategory = updateReceiptOrigins(origins, { categoryId: 33 }, "manual");
  const mixed = receiptFields(second, { ...draft, categoryId: 33 }, initial.date, stores, "15.00", keepCategory);
  expect({ ...draft, categoryId: 33, ...mixed.patch }).toMatchObject({ payeeId: 2, categoryId: 33, date: "2026-12-18" });
});

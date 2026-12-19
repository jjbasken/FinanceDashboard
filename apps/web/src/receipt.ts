import { centsToInput, parseCents } from "@fd/shared";
import type { Draft, Lookups } from "./components/registerModel";

export interface Receipt {
  merchant?: string;
  date?: string;
  total?: string;
  refund?: boolean;
  conflictingPayments?: string[];
}

function lineDate(line: string) {
  const iso = line.match(/\b(20\d\d)[-/.](\d{1,2})[-/.](\d{1,2})\b/);
  const us = line.match(/\b(\d{1,2})[-/.](\d{1,2})[-/.](20\d\d|\d\d)\b/);
  if (!iso && !us) return;
  const year = iso?.[1] ?? us![3]!.padStart(4, "20");
  const month = (iso?.[2] ?? us![1]!).padStart(2, "0");
  const day = (iso?.[3] ?? us![2]!).padStart(2, "0");
  const date = `${year}-${month}-${day}`;
  const parsed = new Date(date);
  if (Number.isFinite(parsed.valueOf()) && parsed.toISOString().startsWith(date)) return date;
}

function receiptAmount(value: string) {
  const match = value.match(/^(\(?\s*-?\s*\$?\s*-?\s*)(\d{1,3}(?:,\d{3})+|\d+)\.\s*(\d{2})\s*([)-]?)\s*(?:USD)?$/i);
  if (!match) return;
  const cents = parseCents(match[2] + "." + match[3]);
  if (cents == null || !Number.isSafeInteger(cents)) return;
  return { cents, negative: /[-(]/.test(match[1]!) || !!match[4] };
}

function transactionDate(lines: string[], refund: boolean) {
  let fallback: string | undefined;
  let afterRefund: string | undefined;
  let inRefund = false;
  for (const line of lines) {
    if (/\b(exp|expires|expiration|valid thru)\b/i.test(line)) continue;
    if (/\b(?:return|refund)\s+(?:by|policy|deadline)\b/i.test(line)) continue;
    const date = lineDate(line);
    if (refund) {
      if (/\b(original|purchase|sale)\b/i.test(line)) continue;
      if (/\b(refund(?:ed)?|return(?:ed)?)\b/i.test(line)) {
        inRefund = true;
        if (date) return date;
      }
      if (inRefund) afterRefund ??= date;
    }
    fallback ??= date;
  }
  return afterRefund ?? fallback;
}

// A zero change line is common on card receipts. Unreadable change is
// ambiguous, so avoid treating the cash tendered as the purchase price.
function hasCashChange(lines: string[]) {
  return lines.some((line, i) => {
    const label = line.match(/^change\b(?:\s+due)?[\s:*=]*/i);
    if (!label) return false;
    const value = line.slice(label[0].length) || lines[i + 1] || "";
    return receiptAmount(value)?.cents !== 0;
  });
}

export function parseReceipt(text: string): Receipt {
  const lines = text.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const receipt: Receipt = {};
  const hasChange = hasCashChange(lines);
  let purchase: { cents: number; rank: number; line: number } | undefined;
  const refunds = new Set<number>();
  let conflictingPurchase = false;
  let partial = false;
  let tip: { cents: number; line: number } | undefined;
  const payments = new Set<number>();
  for (const [i, line] of lines.entries()) {
    // A labeled transaction date can be the only indication of a refund.
    // Avoid matching "return by" deadlines or general return policies.
    if (/^(?:(?:refund|return) date|date (?:refunded|returned))\b/i.test(line)) {
      receipt.refund = true;
      continue;
    }
    // Match transaction headers without treating a store's return policy as a refund.
    if (/^(?:(?:customer|merchandise|sale|credit|partial|partially)\s+)?(?:refund(?:ed)?|return(?:ed)?)(?:\s+(?:receipt|transaction|issued))?(?:\s*#\s*\d+)?[\s:*-]*$/i.test(line)) {
      receipt.refund = true;
      if (/^partial/i.test(line)) partial = true;
      // Bare labels can introduce a wrapped amount. Other headers are never merchants.
      if (!/^(?:partial(?:ly)? refund(?:ed)?|refund(?:ed)?|return)[\s:]*$/i.test(line)) continue;
    }
    const label = line.match(/^(grand total|total refund(?:ed)?|refund total|refund amount|amount refunded|partial(?:ly)? refund(?:ed)?|refunded|refund|return total|return|total paid|total due|total amount|amount paid|amount due|balance due|total|tip|gratuity)\b[\s:*=]*/i);
    if (label) {
      const kind = label[1]!.toLowerCase();
      const value = line.slice(label[0].length) || lines[i + 1] || "";
      const amount = receiptAmount(value);
      const refundLabel = /refund|return/.test(kind);
      if (!amount && refundLabel && !["refund", "return", "refunded"].includes(kind)) {
        receipt.refund = true;
        partial = true;
      }
      const final = kind === "grand total";
      if (!amount && final) {
        // A damaged final total must not expose an earlier pre-discount amount.
        purchase = { cents: 0, rank: 3, line: i };
        conflictingPurchase = true;
      }
      if (!amount) continue;
      // Zero is meaningful for a purchase total, but a cleared balance or
      // zero refund says nothing about the original purchase amount.
      if (!amount.cents && !final && kind !== "total" && kind !== "total amount") continue;
      const { cents, negative } = amount;
      if (kind === "tip" || kind === "gratuity") {
        if (!negative) tip = { cents, line: i };
      } else if (negative && (kind.endsWith("due") || kind.endsWith("paid"))) {
        // A negative balance or tender line can be change owed to the customer.
        continue;
      } else if (refundLabel || (negative && cents > 0)) {
        // Keep the refund separate from the original sale, regardless of print order.
        receipt.refund = true;
        refunds.add(cents);
      } else if (kind.endsWith("paid")) {
        if (!hasChange) payments.add(cents);
      } else {
        const rank = final ? 3 : kind.endsWith("due") ? 1 : 2;
        if (!purchase || rank > purchase.rank) {
          purchase = { cents, rank, line: i };
          conflictingPurchase = false;
        } else if (rank === purchase.rank && purchase.cents !== cents) {
          conflictingPurchase = true;
        }
      }
      continue;
    }
    if (i < 4 && !receipt.merchant && /[a-z]{2}/i.test(line) && line.length <= 70 &&
        !/^(?:\d+\s|www\.|https?:|date|time|receipt|customer copy|sale|cashier|tel|phone|subtotal|sub total|tax|thank you|order|visa|cash)\b/i.test(line) &&
        !/\d\.\d{2}\b|@|\d{3}[- )]/.test(line) && !lineDate(line)) {
      receipt.merchant = line.replace(/^welcome to\s+/i, "");
    }
  }
  const date = transactionDate(lines, !!receipt.refund);
  if (date) receipt.date = date;
  const paid = payments.size === 1 ? [...payments][0] : undefined;
  let total = conflictingPurchase ? undefined : purchase?.cents ?? paid;
  if (receipt.refund) {
    // Never substitute the original sale for a missing partial refund.
    if (refunds.size === 1) total = [...refunds][0];
    else if (partial || refunds.size > 1) total = undefined;
  } else if (payments.size > 1) {
    // Multiple tenders cannot establish a total or confirm whether a tip was included.
    receipt.conflictingPayments = [...payments].sort((a, b) => a - b).map(centsToInput);
    total = undefined;
  } else if (total && purchase && tip && tip.line > purchase.line) {
    // A tip before the total is already included. A later tip can explain why
    // the final payment exceeds the printed check, unlike cash or split tender.
    const withTip = purchase.cents + tip.cents;
    if (paid === withTip || (paid == null && !hasChange && purchase.rank === 2)) total = withTip;
  }
  if (total && Number.isSafeInteger(total)) receipt.total = centsToInput(total);
  return receipt;
}

export function needsReceiptReview(receipt: Receipt, draft: Draft, rescan = false) {
  if (receipt.refund || receipt.conflictingPayments) return true;
  if (!receipt.total) return !!(receipt.merchant || receipt.date);
  return rescan || !!(draft.payment || draft.deposit);
}

// Track edits explicitly: choosing the original date or clearing a category
// is still a manual decision, even when the value equals a form default.
export type ReceiptOrigins = Partial<Record<"merchant" | "category" | "date", "scan" | "manual">>;

export function updateReceiptOrigins(previous: ReceiptOrigins, patch: Partial<Draft>, source: "scan" | "manual") {
  if (!("payeeId" in patch || "payeeName" in patch || "categoryId" in patch || "date" in patch)) return previous;
  const next = { ...previous };
  if ("payeeName" in patch || "payeeId" in patch) next.merchant = source;
  if ("categoryId" in patch) next.category = source;
  if ("date" in patch) next.date = source;
  return next;
}

/** Only a reviewed amount may replace an existing entry or switch its direction. */
export function receiptFields(
  { merchant, date, total, refund }: Receipt,
  d: Draft,
  initialDate: string,
  l: Pick<Lookups, "account" | "payeeById">,
  reviewedAmount?: string,
  origins: ReceiptOrigins = {},
) {
  const patch: Partial<Draft> = {};
  const fields: string[] = [];
  if (reviewedAmount) {
    patch.payment = refund ? "" : reviewedAmount;
    patch.deposit = refund ? reviewedAmount : "";
    fields.push("amount");
  } else if (total && !d.payment && !d.deposit) {
    if (refund) patch.deposit = total;
    else patch.payment = total;
    fields.push("amount");
  }
  // Discard prior scan suggestions even when the new photo lacks that field.
  // A category suggested for the old merchant must not follow the new one.
  if (origins.merchant === "scan") {
    patch.payeeId = null;
    patch.payeeName = "";
  }
  if (origins.category === "scan") patch.categoryId = null;
  if (origins.date === "scan") patch.date = initialDate;

  const canFillMerchant = origins.merchant === "scan" ||
    (!origins.merchant && !d.payeeName && d.payeeId == null);
  if (merchant && canFillMerchant) {
    const match = [...l.payeeById.values()].find(p =>
      !p.transferAccountId && p.name.toLowerCase() === merchant.toLowerCase());
    patch.payeeName = match?.name ?? merchant;
    patch.payeeId = match?.id ?? null;
    fields.push("merchant");
    const canFillCategory = origins.category === "scan" || (!origins.category && d.categoryId == null);
    if (l.account.onBudget && !d.split && canFillCategory && match?.lastCategoryId != null) {
      patch.categoryId = match.lastCategoryId;
      fields.push("category");
    }
  }
  if (date && (origins.date === "scan" || (!origins.date && (!d.date || d.date === initialDate)))) {
    patch.date = date;
    fields.push("date");
  }
  return { patch, fields };
}

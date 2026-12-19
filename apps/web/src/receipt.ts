import { centsToInput, parseCents } from "@fd/shared";
import type { Draft, Lookups } from "./components/registerModel";

export interface Receipt {
  merchant?: string;
  date?: string;
  total?: string;
  refund?: boolean;
}

function receiptDate(line: string) {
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

export function parseReceipt(text: string): Receipt {
  const lines = text.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const receipt: Receipt = {};
  const hasChange = lines.some(line => /^change\b/i.test(line));
  let purchase: { cents: number; rank: number; line: number } | undefined;
  let refund: number | undefined;
  let partial = false;
  let tip: { cents: number; line: number } | undefined;
  let paid: number | undefined;
  for (const [i, line] of lines.entries()) {
    if (!receipt.date && !/\b(exp|expires|expiration|valid thru)\b/i.test(line)) {
      receipt.date = receiptDate(line);
    }
    // Match transaction headers without treating a store's return policy as a refund.
    if (/^(?:(?:customer|merchandise|sale|credit|partial|partially)\s+)?(?:refund(?:ed)?|return(?:ed)?)(?:\s+(?:receipt|transaction|issued))?(?:\s*#\s*\d+)?[\s:*-]*$/i.test(line)) {
      receipt.refund = true;
      if (/^partial/i.test(line)) partial = true;
      // Bare labels can introduce a wrapped amount. Other headers are never merchants.
      if (!/^(?:partial refund|refund(?:ed)?|return)[\s:]*$/i.test(line)) continue;
    }
    const label = line.match(/^(grand total|total refund(?:ed)?|refund total|refund amount|amount refunded|partial refund|refunded|refund|return total|return|total paid|total due|total amount|amount paid|amount due|balance due|total|tip|gratuity)\b[\s:*=]*/i);
    if (label) {
      const kind = label[1]!.toLowerCase();
      const value = line.slice(label[0].length) || lines[i + 1] || "";
      const amount = receiptAmount(value);
      if (!amount && /^(?:partial refund|refund total|refund amount|amount refunded|total refunded|return total)$/.test(kind)) {
        receipt.refund = true;
        partial = true;
      }
      if (!amount?.cents) continue;
      const { cents, negative } = amount;
      if (kind === "tip" || kind === "gratuity") {
        if (!negative) tip = { cents, line: i };
      } else if (negative && (kind.endsWith("due") || kind.endsWith("paid"))) {
        // A negative balance or tender line can be change owed to the customer.
        continue;
      } else if (/refund|return/.test(kind) || negative) {
        // Keep the refund separate from the original sale, regardless of print order.
        receipt.refund = true;
        refund = cents;
      } else if (kind.endsWith("paid")) {
        if (!hasChange) paid = cents;
      } else {
        const rank = kind === "grand total" ? 3 : kind.endsWith("due") ? 1 : 2;
        if (!purchase || rank >= purchase.rank) purchase = { cents, rank, line: i };
      }
      continue;
    }
    if (i < 4 && !receipt.merchant && /[a-z]{2}/i.test(line) && line.length <= 70 &&
        !/^(?:\d+\s|www\.|https?:|date|time|receipt|customer copy|sale|cashier|tel|phone|subtotal|sub total|tax|thank you|order|visa|cash)\b/i.test(line) &&
        !/\d\.\d{2}\b|@|\d{3}[- )]/.test(line) && !receiptDate(line)) {
      receipt.merchant = line.replace(/^welcome to\s+/i, "");
    }
  }
  let total = purchase?.cents ?? paid;
  if (receipt.refund) {
    // Never substitute the original sale for a missing partial refund.
    total = refund ?? (partial ? undefined : total);
  } else if (purchase && tip && tip.line > purchase.line) {
    // A tip before the total is already included. A later tip can explain why
    // the final payment exceeds the printed check, unlike cash or split tender.
    const withTip = purchase.cents + tip.cents;
    if (paid === withTip || (paid == null && !hasChange && purchase.rank === 2)) total = withTip;
  }
  if (total && Number.isSafeInteger(total)) receipt.total = centsToInput(total);
  return receipt;
}

/** Apply suggestions only to fields still blank or at their original default. */
export function receiptFields(
  { merchant, date, total, refund }: Receipt,
  d: Draft,
  initialDate: string,
  l: Pick<Lookups, "account" | "payeeById">,
) {
  const patch: Partial<Draft> = {};
  const fields: string[] = [];
  if (total && !d.payment && !d.deposit) {
    if (refund) patch.deposit = total;
    else patch.payment = total;
    fields.push("amount");
  }
  if (merchant && !d.payeeName && d.payeeId == null) {
    const match = [...l.payeeById.values()].find(p =>
      !p.transferAccountId && p.name.toLowerCase() === merchant.toLowerCase());
    patch.payeeName = match?.name ?? merchant;
    patch.payeeId = match?.id ?? null;
    fields.push("merchant");
    if (l.account.onBudget && !d.split && d.categoryId == null && match?.lastCategoryId != null) {
      patch.categoryId = match.lastCategoryId;
      fields.push("category");
    }
  }
  if (date && (!d.date || d.date === initialDate)) {
    patch.date = date;
    fields.push("date");
  }
  return { patch, fields };
}

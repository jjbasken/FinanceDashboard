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

export function parseReceipt(text: string): Receipt {
  const lines = text.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const receipt: Receipt = {};
  const hasChange = lines.some(line => /^change\b/i.test(line));
  let priority = 0;
  for (const [i, line] of lines.entries()) {
    if (!receipt.date && !/\b(exp|expires|expiration|valid thru)\b/i.test(line)) {
      receipt.date = receiptDate(line);
    }
    // Ignore boilerplate such as "return policy" or "no refunds".
    if (/^(?:(?:customer|merchandise|sale|credit)\s+)?(?:refund|return)(?:\s+(?:receipt|transaction|issued))?[\s:*-]*$/i.test(line)) {
      receipt.refund = true;
      if (!/^refund[\s:]*$/i.test(line)) continue;
    }
    const label = line.match(/^(grand total|total refund|refund total|refund amount|amount refunded|refund|return total|total paid|total due|total amount|amount paid|amount due|balance due|total)\b[\s:*=]*/i);
    if (label) {
      const kind = label[1]!.toLowerCase();
      if (kind !== "refund" && /refund|return/.test(kind)) receipt.refund = true;
      const value = line.slice(label[0].length) || lines[i + 1] || "";
      const amount = value.match(/^(\(?\s*-?\s*\$?\s*-?\s*)(\d{1,3}(?:,\d{3})+|\d+)\.\s*(\d{2})\s*([)-]?)\s*(?:USD)?$/i);
      if (!amount) continue;
      const total = amount[2]!.replaceAll(",", "") + "." + amount[3];
      if (Number(total) === 0) continue;
      // Payment lines can be cash tendered or only one part of a split payment.
      if (kind.endsWith("paid") && hasChange) continue;
      const rank = kind === "grand total" ? 4
        : kind === "total" || kind === "total amount" || /refund|return/.test(kind) ? 3
        : kind.endsWith("due") ? 2 : 1;
      if (rank >= priority) {
        receipt.total = total;
        priority = rank;
        if (/refund|return/.test(kind) || /[-(]/.test(amount[1]!) || amount[4]) receipt.refund = true;
      }
      continue;
    }
    if (i < 4 && !receipt.merchant && /[a-z]{2}/i.test(line) && line.length <= 70 &&
        !/^(?:\d+\s|www\.|https?:|date|time|receipt|customer copy|sale|cashier|tel|phone|subtotal|sub total|tax|thank you|order|visa|cash)\b/i.test(line) &&
        !/\d\.\d{2}\b|@|\d{3}[- )]/.test(line) && !receiptDate(line)) {
      receipt.merchant = line.replace(/^welcome to\s+/i, "");
    }
  }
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

import { centsToInput, evaluateCents } from "@fd/shared";
import { AmountInput } from "./AmountInput";
import { Dialog } from "./Dialog";
import { useEffect, useRef, useState } from "react";
import type { Receipt } from "../receipt";

export function ReceiptScan({ onRead }: { onRead: (receipt: Receipt) => string }) {
  const input = useRef<HTMLInputElement>(null);
  const active = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const apply = useRef(onRead);
  useEffect(() => { apply.current = onRead; }, [onRead]);
  useEffect(() => () => active.current?.abort(), []);

  async function read(file: File) {
    const controller = new AbortController();
    active.current = controller;
    const timeout = window.setTimeout(() => {
      controller.abort();
      setBusy(false);
      setMessage("Scan timed out. Check your connection and try again.");
    }, 90000);
    controller.signal.addEventListener("abort", () => clearTimeout(timeout), { once: true });
    setBusy(true);
    setMessage("Reading receipt on this device…");
    try {
      const { scanReceipt } = await import("../scanReceipt");
      const receipt = await scanReceipt(file, controller.signal);
      if (!controller.signal.aborted) setMessage(apply.current(receipt));
    } catch {
      if (!controller.signal.aborted) setMessage("Couldn’t read this image. Try a clear, upright photo or enter details manually.");
    } finally {
      clearTimeout(timeout);
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return <div className="receipt-scan">
    <input ref={input} type="file" hidden accept="image/*" aria-label="Receipt photo" onChange={e => {
      const file = e.target.files?.[0];
      e.target.value = "";
      if (file) void read(file);
    }} />
    <button type="button" className="link-button" onClick={() => {
      if (!busy) return input.current?.click();
      active.current?.abort();
      setBusy(false);
      setMessage("");
    }}>{busy ? "Cancel scan" : "Scan receipt"}</button>
    <small className="muted" role="status">{message || "Take or choose a photo. It stays on this device."}</small>
  </div>;
}

export function ReceiptReview({ receipt, current, split, merchant, date, category, onApply, onClose }: {
  receipt: Receipt;
  current: string;
  split: boolean;
  merchant: string;
  date: string;
  category?: string;
  onApply: (amount: string) => void;
  onClose: () => void;
}) {
  // Never default an unreadable refund to the expense already in the draft.
  const [amount, setAmount] = useState(receipt.total ?? "");
  const [error, setError] = useState<string>();
  function apply() {
    const cents = evaluateCents(amount);
    if (cents == null || cents <= 0 || !Number.isSafeInteger(cents)) {
      setError("Enter a positive amount before applying the receipt.");
      return;
    }
    onApply(centsToInput(cents));
  }
  return <Dialog title={receipt.refund ? "Review refund" : "Review receipt"}
    submitLabel={receipt.refund ? "Apply as income" : "Apply as expense"}
    onClose={onClose} onSubmit={apply} error={error} guardChanges={false}>
    {receipt.refund && <p>This looks like a refund. Applying it switches the transaction to Income{split && " and reverses the split amounts"}.</p>}
    <div className="field">
      <span>Transaction after applying</span>
      <strong>{merchant || "No merchant"}</strong>
      <div>{date || "No date"}{category && " · " + category}</div>
    </div>
    {receipt.merchant && receipt.merchant.toLowerCase() !== merchant.toLowerCase() &&
      <small className="muted">Keeping your merchant entry. The scan read “{receipt.merchant}”.</small>}
    {receipt.date && receipt.date !== date &&
      <small className="muted">Keeping your date entry. The scan read {receipt.date}.</small>}
    {current && <p>The current expense amount is <strong>{current}</strong>. Applying replaces it with the amount below.</p>}
    {receipt.conflictingPayments
      ? <p>The receipt lists different payments ({receipt.conflictingPayments.join(", ")}). Check the receipt and enter the correct total.</p>
      : receipt.total ? <p>The scanned amount is <strong>{receipt.total}</strong>.</p>
        : <p>The scan found no reliable total. Check the receipt and enter the amount.</p>}
    <label className="field"><span>{receipt.refund ? "Refund amount" : "Expense amount"}</span>
      <AmountInput data-autofocus value={amount} onChange={value => { setAmount(value); setError(undefined); }} />
    </label>
    <small className="muted">Cancel to leave the transaction unchanged.</small>
  </Dialog>;
}

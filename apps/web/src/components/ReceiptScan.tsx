import { centsToInput, evaluateCents } from "@fd/shared";
import { AmountInput } from "./AmountInput";
import { Dialog } from "./Dialog";
import { useEffect, useRef, useState } from "react";
import type { Receipt } from "../receipt";

/** onRead returns the status to show, or a promise of it while a review dialog is open. */
export function ReceiptScan({ onRead }: { onRead: (receipt: Receipt) => string | Promise<string> }) {
  const camera = useRef<HTMLInputElement>(null);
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
      if (controller.signal.aborted) return;
      // The review dialog is not part of the scan, so it must not time out.
      clearTimeout(timeout);
      setBusy(false);
      setMessage("");
      const status = await apply.current(receipt);
      if (!controller.signal.aborted) setMessage(status);
    } catch {
      if (!controller.signal.aborted) setMessage("Couldn’t read this image. Try a clear, upright photo or enter details manually.");
    } finally {
      clearTimeout(timeout);
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  // Picking a photo is not an edit; the dialog tracks changes from the draft once a scan applies.
  return <div className="receipt-scan">
    {/* Phones open the rear camera; desktops ignore capture and show a file picker. */}
    <input ref={camera} type="file" hidden accept="image/*" capture="environment" aria-label="Take receipt photo"
      onInput={e => e.stopPropagation()} onChange={e => {
        e.stopPropagation();
        const file = e.target.files?.[0];
        e.target.value = "";
        if (file) void read(file);
      }} />
    <button type="button" className="btn receipt-scan-button" aria-busy={busy} onClick={() => {
      if (!busy) return camera.current?.click();
      active.current?.abort();
      setBusy(false);
      setMessage("");
    }}>
      {busy
        ? <span className="receipt-scan-spinner" aria-hidden />
        : <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
          <path d="M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z" />
          <circle cx="12" cy="13" r="3.5" />
        </svg>}
      {busy ? "Cancel scan" : "Scan receipt"}
    </button>
    <small className="muted" role="status">{message || "Photograph the receipt to fill in the details. The photo stays on this device."}</small>
  </div>;
}

export function ReceiptReview({ receipt, current, income, split, merchant, date, category, onApply, onClose }: {
  receipt: Receipt;
  current: string;
  /** The form is currently recording income, as after an earlier refund scan. */
  income: boolean;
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
    {receipt.refund && !income && <p>This looks like a refund. Applying it switches the transaction to Income{split && " and reverses the split amounts"}.</p>}
    {receipt.refund && income && <p>This looks like a refund. It will be recorded as income.</p>}
    {!receipt.refund && income && <p>This looks like a purchase. Applying it switches the transaction back to Expense{split && " and reverses the split amounts"}.</p>}
    <div className="field">
      <span>Transaction after applying</span>
      <strong>{merchant || "No merchant"}</strong>
      <div>{date || "No date"}{category && " · " + category}</div>
    </div>
    {receipt.merchant && receipt.merchant.toLowerCase() !== merchant.toLowerCase() &&
      <small className="muted">Keeping your merchant entry. The scan read “{receipt.merchant}”.</small>}
    {receipt.date && receipt.date !== date &&
      <small className="muted">Keeping your date entry. The scan read {receipt.date}.</small>}
    {current && <p>The current {income ? "income" : "expense"} amount is <strong>{current}</strong>. Applying replaces it with the amount below.</p>}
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

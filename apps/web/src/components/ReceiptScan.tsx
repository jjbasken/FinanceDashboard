import { askConfirm } from "./Feedback";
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
      clearTimeout(timeout);
      if (controller.signal.aborted) return;
      if (receipt.refund && !await askConfirm(
        "This looks like a refund. Switch this transaction to Income and apply the receipt? Cancel to leave the form unchanged.",
      )) {
        if (!controller.signal.aborted) setMessage("Receipt skipped. No details changed.");
        return;
      }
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

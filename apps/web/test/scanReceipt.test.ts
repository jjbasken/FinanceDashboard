import { expect, test } from "bun:test";
import { recognizeReceipt } from "../src/scanReceipt";

for (const stage of ["load", "loadLanguage", "initialize", "recognize"]) {
  test("cancelling during " + stage + " terminates the OCR worker", async () => {
    const original = globalThis.Worker;
    const controller = new AbortController();
    let terminated = 0;
    class FakeWorker {
      onmessage!: (message: object) => void;
      postMessage({ action, jobId }: { action: string; jobId: string }) {
        if (action === stage) controller.abort();
        else this.onmessage({ data: { jobId, status: "resolve" } });
      }
      terminate() { terminated++; }
    }
    try {
      globalThis.Worker = FakeWorker as unknown as typeof Worker;
      await expect(recognizeReceipt(new Uint8Array(), controller.signal)).rejects.toMatchObject({ name: "AbortError" });
      expect(terminated).toBe(1);
    } finally {
      globalThis.Worker = original;
    }
  });
}

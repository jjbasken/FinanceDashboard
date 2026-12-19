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

test("decoding asks for EXIF rotation and falls back where that option is unsupported", async () => {
  const original = globalThis.createImageBitmap;
  const { decodeUpright } = await import("../src/scanReceipt");
  const calls: unknown[] = [];
  try {
    globalThis.createImageBitmap = (async (_: Blob, options?: ImageBitmapOptions) => {
      calls.push(options);
      return "bitmap";
    }) as typeof createImageBitmap;
    expect(await decodeUpright(new Blob())).toBe("bitmap" as unknown as ImageBitmap);
    expect(calls).toEqual([{ imageOrientation: "from-image" }]);

    calls.length = 0;
    globalThis.createImageBitmap = (async (_: Blob, options?: ImageBitmapOptions) => {
      calls.push(options);
      if (options) throw new TypeError("The provided value 'from-image' is not a valid enum value");
      return "bitmap";
    }) as typeof createImageBitmap;
    expect(await decodeUpright(new Blob())).toBe("bitmap" as unknown as ImageBitmap);
    expect(calls).toEqual([{ imageOrientation: "from-image" }, undefined]);

    // An unreadable image is still an error, not a retry.
    globalThis.createImageBitmap = (async () => { throw new DOMException("bad image", "InvalidStateError"); }) as typeof createImageBitmap;
    await expect(decodeUpright(new Blob())).rejects.toMatchObject({ name: "InvalidStateError" });
  } finally {
    globalThis.createImageBitmap = original;
  }
});

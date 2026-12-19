import { createWorker, OEM, PSM } from "tesseract.js";
import { parseReceipt } from "./receipt";

export async function scanReceipt(file: File, signal: AbortSignal) {
  const image = await createImageBitmap(file);
  const canvas = document.createElement("canvas");
  try {
    // Limit the working set for full-resolution phone photos.
    const scale = Math.min(1, 2400 / Math.max(image.width, image.height));
    canvas.width = Math.round(image.width * scale);
    canvas.height = Math.round(image.height * scale);
    const ctx = canvas.getContext("2d", { alpha: false })!;
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  } finally {
    image.close();
  }
  signal.throwIfAborted();
  const worker = await createWorker("eng", OEM.LSTM_ONLY, {
    workerBlobURL: false,
    workerPath: "/ocr/worker.min.js",
    corePath: "/ocr/tesseract-core-lstm.wasm.js",
    langPath: "/ocr",
    errorHandler: () => {}, // The rejected job is handled by the form.
  });
  const stop = () => void worker.terminate();
  try {
    signal.throwIfAborted();
    signal.addEventListener("abort", stop);
    await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_BLOCK });
    const { data } = await worker.recognize(canvas);
    return parseReceipt(data.text);
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
  }
}

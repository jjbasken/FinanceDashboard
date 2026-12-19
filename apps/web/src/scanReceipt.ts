import { parseReceipt } from "./receipt";

export async function scanReceipt(file: File, signal: AbortSignal) {
  signal.throwIfAborted();
  const image = await decodeUpright(file);
  const canvas = document.createElement("canvas");
  try {
    signal.throwIfAborted();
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
  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(value => value ? resolve(value) : reject(new Error("Image encoding failed"))));
  return recognizeReceipt(new Uint8Array(await blob.arrayBuffer()), signal);
}

// Phone cameras often store portrait shots sideways with an EXIF rotation tag. Ask for it to be
// applied; browsers that predate the "from-image" value reject it, so fall back to their default.
export async function decodeUpright(file: Blob) {
  try {
    return await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch (err) {
    if (!(err instanceof TypeError)) throw err;
    return createImageBitmap(file);
  }
}

// Tesseract.js 7's createWorker only exposes terminate() after initialization.
// Own the dedicated worker from the first message so abort can stop any stage.
export async function recognizeReceipt(image: Uint8Array, signal: AbortSignal) {
  signal.throwIfAborted();
  const worker = new Worker("/ocr/worker.min.js");
  let rejectJob: (reason: unknown) => void;
  const abort = () => rejectJob(signal.reason);
  signal.addEventListener("abort", abort);
  function job<T = unknown>(action: string, payload: object) {
    return new Promise<T>((resolve, reject) => {
      rejectJob = reject;
      signal.throwIfAborted();
      worker.onerror = worker.onmessageerror = () => reject(new Error("OCR worker failed"));
      worker.onmessage = ({ data }) => {
        if (data.jobId !== action) return;
        if (data.status === "resolve") resolve(data.data);
        if (data.status === "reject") reject(new Error("OCR failed during " + action));
      };
      worker.postMessage({ workerId: "receipt", jobId: action, action, payload });
    });
  }

  try {
    await job("load", { options: { lstmOnly: true, corePath: "/ocr/tesseract-core-lstm.wasm.js" } });
    await job("loadLanguage", { langs: "eng", options: { langPath: "/ocr", gzip: true, lstmOnly: true } });
    await job("initialize", { langs: "eng", oem: 1 }); // LSTM only
    await job("setParameters", { params: { tessedit_pageseg_mode: "6" } }); // Single text block
    const result = await job<{ text: string }>("recognize", { image, options: {}, output: { text: true } });
    return parseReceipt(result.text);
  } finally {
    signal.removeEventListener("abort", abort);
    worker.terminate();
  }
}

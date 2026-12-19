import { viteStaticCopy } from "vite-plugin-static-copy";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), viteStaticCopy({ targets: [
    { src: "node_modules/tesseract.js/dist/worker.min.js{,.LICENSE.txt}", dest: "ocr", rename: { stripBase: true } },
    { src: "node_modules/tesseract.js-core/tesseract-core-lstm.wasm.js", dest: "ocr", rename: { stripBase: true } },
    { src: "node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz", dest: "ocr", rename: { stripBase: true } },
  ] })],
  server: {
    port: 5173,
    proxy: { "/api": "http://localhost:3000" },
  },
});

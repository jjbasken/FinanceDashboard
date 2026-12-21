import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ReceiptScan } from "../src/components/ReceiptScan";

test("receipt scanning offers one rear-camera input and no gallery action", () => {
  const html = renderToStaticMarkup(<ReceiptScan onRead={() => ""} />);
  expect(html.match(/type="file"/g)).toHaveLength(1);
  expect(html).toContain('capture="environment"');
  expect(html).toContain("Scan receipt");
  expect(html).not.toContain("Choose photo");
});

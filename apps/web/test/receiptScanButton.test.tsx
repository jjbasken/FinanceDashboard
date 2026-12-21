import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { Dialog } from "../src/components/Dialog";
import { renderToStaticMarkup } from "react-dom/server";
import { ReceiptScan } from "../src/components/ReceiptScan";

test("receipt scanning offers one rear-camera input and no gallery action", () => {
  const html = renderToStaticMarkup(<ReceiptScan onRead={() => ""} />);
  expect(html.match(/type="file"/g)).toHaveLength(1);
  expect(html).toContain('capture="environment"');
  expect(html).toContain("Scan receipt");
  expect(html).not.toContain("Choose photo");
});

test("canceling the receipt picker keeps the purchase open, but canceling the dialog closes it", () => {
  const browser = new Window();
  const container = browser.document.createElement("div");
  browser.document.body.append(container);
  const root = createRoot(container as unknown as HTMLElement);
  let closes = 0;
  Object.assign(globalThis, { window: browser, IS_REACT_ACT_ENVIRONMENT: true });
  try {
    act(() => root.render(
      <Dialog title="Add purchase" submitLabel="Save purchase" onSubmit={() => {}} onClose={() => closes++}>
        <ReceiptScan onRead={() => ""} />
      </Dialog>
    ));
    const picker = container.querySelector('input[type="file"]')!;
    picker.dispatchEvent(new browser.Event("cancel", { bubbles: true }));
    expect(closes).toBe(0);

    container.querySelector("dialog")!.dispatchEvent(new browser.Event("cancel", { cancelable: true }));
    expect(closes).toBe(1);
  } finally {
    act(() => root.unmount());
    Reflect.deleteProperty(globalThis, "window");
    Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
    browser.close();
  }
});

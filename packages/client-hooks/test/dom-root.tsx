import { JSDOM } from "jsdom";
import type { ReactNode } from "react";

type Globals = Record<"window" | "document" | "navigator", unknown>;

export async function openDomRoot() {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    pretendToBeVisual: true,
    url: "http://localhost/",
  });
  const target = globalThis as unknown as Globals;
  const saved: Globals = {
    window: target.window,
    document: target.document,
    navigator: target.navigator,
  };
  const install = (values: Globals) => {
    for (const key of Object.keys(values) as (keyof Globals)[])
      Object.defineProperty(globalThis, key, {
        value: values[key],
        configurable: true,
        writable: true,
      });
  };
  install({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
  });
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  const { act } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const host = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(host);
  const root = createRoot(host);
  return {
    dom,
    act,
    render: (node: ReactNode) =>
      act(async () => {
        root.render(node);
      }),
    close: async () => {
      await act(async () => {
        root.unmount();
      });
      dom.window.close();
      install(saved);
    },
  };
}

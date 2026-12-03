import { afterEach, expect, test } from "bun:test";

import {
  ClientRuntimeProvider,
  configureClientHooksRuntime,
  DEFAULT_CLIENT_RUNTIME,
  getClientHooksRuntime,
  resetClientHooksRuntime,
  useClientRuntime,
  type ClientRuntime,
} from "../src/runtime";
import { openDomRoot } from "./dom-root";

afterEach(resetClientHooksRuntime);

const offlineReachability: ClientRuntime["reachability"] = {
  isOnline: () => false,
  subscribe: () => () => {},
};

test("without a DOM the default runtime is online, visible and runs input-quiet work at once", () => {
  expect(DEFAULT_CLIENT_RUNTIME.reachability.isOnline()).toBe(true);
  expect(DEFAULT_CLIENT_RUNTIME.lifecycle.isVisible()).toBe(true);
  let ran = 0;
  DEFAULT_CLIENT_RUNTIME.whenInputQuiet(() => {
    ran++;
  }, 1000);
  expect(ran).toBe(1);
  expect(
    DEFAULT_CLIENT_RUNTIME.reachability.subscribe(() => {}),
  ).toBeFunction();
});

test("configureClientHooksRuntime replaces only the adapters it names", () => {
  configureClientHooksRuntime({ reachability: offlineReachability });
  const runtime = getClientHooksRuntime();
  expect(runtime.reachability).toBe(offlineReachability);
  expect(runtime.lifecycle).toBe(DEFAULT_CLIENT_RUNTIME.lifecycle);
});

test("a provider overrides the configured runtime for its subtree", async () => {
  const toast = { error: () => {} };
  configureClientHooksRuntime({ toast });
  const seen: ClientRuntime[] = [];
  function Probe() {
    seen.push(useClientRuntime());
    return null;
  }
  const root = await openDomRoot();
  try {
    await root.render(
      <>
        <Probe />
        <ClientRuntimeProvider runtime={{ reachability: offlineReachability }}>
          <Probe />
        </ClientRuntimeProvider>
      </>,
    );
    const [outside, inside] = seen;
    expect(outside.reachability).toBe(DEFAULT_CLIENT_RUNTIME.reachability);
    expect(inside.reachability).toBe(offlineReachability);
    expect(inside.toast).toBe(toast);
  } finally {
    await root.close();
  }
});

test("the browser default reads the online flag and its events", async () => {
  const root = await openDomRoot();
  try {
    let changes = 0;
    const stop = DEFAULT_CLIENT_RUNTIME.reachability.subscribe(() => changes++);
    root.dom.window.dispatchEvent(new root.dom.window.Event("offline"));
    root.dom.window.dispatchEvent(new root.dom.window.Event("online"));
    stop();
    root.dom.window.dispatchEvent(new root.dom.window.Event("offline"));
    expect(changes).toBe(2);
    expect(DEFAULT_CLIENT_RUNTIME.reachability.isOnline()).toBe(true);
  } finally {
    await root.close();
  }
});

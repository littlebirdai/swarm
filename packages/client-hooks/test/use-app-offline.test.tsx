import { expect, test } from "bun:test";
import { ConvexProvider, type ConvexReactClient } from "convex/react";
import { WEBSOCKET_HANDSHAKE_TIMEOUT_MS } from "@codecast/network";

import { ClientRuntimeProvider, type ClientRuntime } from "../src/runtime";
import {
  DISCONNECT_GRACE_MS,
  useAppOffline,
  type AppOffline,
} from "../src/use-app-offline";
import { openDomRoot } from "./dom-root";

function fakeReachability(initial: boolean) {
  let online = initial;
  const listeners = new Set<() => void>();
  const reachability: ClientRuntime["reachability"] = {
    isOnline: () => online,
    subscribe: (onChange) => {
      listeners.add(onChange);
      return () => listeners.delete(onChange);
    },
  };
  return {
    reachability,
    set(next: boolean) {
      online = next;
      listeners.forEach((l) => l());
    },
  };
}

function connectedConvex(): ConvexReactClient {
  return {
    subscribeToConnectionState: () => () => {},
    connectionState: () => ({ isWebSocketConnected: true }),
  } as unknown as ConvexReactClient;
}

test("the disconnect grace outlasts the recovering socket handshake", () => {
  expect(DISCONNECT_GRACE_MS).toBeGreaterThan(WEBSOCKET_HANDSHAKE_TIMEOUT_MS);
});

test("useAppOffline reads the injected reachability and follows its changes", async () => {
  const fake = fakeReachability(true);
  const seen: AppOffline[] = [];
  function Probe() {
    seen.push(useAppOffline());
    return null;
  }
  const root = await openDomRoot();
  try {
    await root.render(
      <ConvexProvider client={connectedConvex()}>
        <ClientRuntimeProvider runtime={{ reachability: fake.reachability }}>
          <Probe />
        </ClientRuntimeProvider>
      </ConvexProvider>,
    );
    expect(seen.at(-1)).toEqual({ offline: false, online: true });
    await root.act(async () => {
      fake.set(false);
    });
    expect(seen.at(-1)).toEqual({ offline: false, online: false });
    await root.act(async () => {
      fake.set(true);
    });
    expect(seen.at(-1)).toEqual({ offline: false, online: true });
  } finally {
    await root.close();
  }
});

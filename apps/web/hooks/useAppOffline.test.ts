import { describe, expect, it } from "bun:test";
import { WEBSOCKET_HANDSHAKE_TIMEOUT_MS } from "@codecast/network";
import { DISCONNECT_GRACE_MS } from "./useAppOffline";

describe("DISCONNECT_GRACE_MS", () => {
  it("outlasts the recovering socket handshake so a healthy connect cannot flash Reconnecting", () => {
    expect(DISCONNECT_GRACE_MS).toBeGreaterThan(WEBSOCKET_HANDSHAKE_TIMEOUT_MS);
  });
});

import { describe, expect, it } from "bun:test";
import {
  initialClientState,
  isClientClosed,
  isClientHydrating,
  isClientMemoryFallback,
  transitionClient,
} from "./client-machine";

describe("client state machine", () => {
  it("tracks sqlite flush phases and hydration", () => {
    let s = initialClientState(true);
    expect(s).toEqual({ kind: "sqlite", hydrating: false, flush: "idle" });

    s = transitionClient(s, { type: "set-hydrating", value: true });
    expect(isClientHydrating(s)).toBe(true);
    s = transitionClient(s, { type: "set-hydrating", value: false });

    s = transitionClient(s, { type: "buffer-write" });
    expect(s.kind === "sqlite" && s.flush).toBe("buffered");

    s = transitionClient(s, { type: "flush-start" });
    expect(s.kind === "sqlite" && s.flush).toBe("flushing");

    s = transitionClient(s, { type: "flush-done", hasMoreBuffered: false });
    expect(s.kind === "sqlite" && s.flush).toBe("idle");

    s = transitionClient(s, { type: "flush-start" });
    expect(s.kind === "sqlite" && s.flush).toBe("idle");
  });

  it("moves to memory-fallback, recovers on rotation-limit purge, and locks in closed state", () => {
    let s = initialClientState(true);
    s = transitionClient(s, {
      type: "enter-memory-fallback",
      reason: "rotation-limit",
    });
    expect(isClientMemoryFallback(s)).toBe(true);

    const recovered = transitionClient(s, { type: "recover-sqlite" });
    expect(recovered.kind).toBe("sqlite");

    s = transitionClient(s, { type: "close" });
    expect(isClientClosed(s)).toBe(true);
    expect(isClientMemoryFallback(s)).toBe(true);

    s = transitionClient(s, {
      type: "enter-memory-fallback",
      reason: "ignored",
    });
    expect(isClientClosed(s)).toBe(true);
  });
});

import { describe, expect, it } from "bun:test";
import {
  INITIAL_BOOT_PHASE,
  canReleaseClientStateOnPaint,
  filterPaintKeysForScope,
  transitionBoot,
} from "./boot-machine";

describe("boot hydration state machine", () => {
  it("moves cold -> loading-critical -> painted -> hydrating-deferred -> painted", () => {
    let s = INITIAL_BOOT_PHASE;
    s = transitionBoot(s, { type: "start", hasSyncPaint: false });
    expect(s).toEqual({ kind: "loading-critical", hasSyncPaint: false });

    s = transitionBoot(s, { type: "begin-deferred" });
    expect(s.kind).toBe("loading-critical");

    s = transitionBoot(s, { type: "critical-loaded" });
    expect(s.kind).toBe("painted");

    s = transitionBoot(s, { type: "begin-deferred" });
    expect(s.kind).toBe("hydrating-deferred");

    s = transitionBoot(s, { type: "deferred-loaded" });
    expect(s.kind).toBe("painted");

    s = transitionBoot(s, { type: "start", hasSyncPaint: true });
    expect(s.kind).toBe("painted");
  });

  it("gates early paint release on synchronous paint cache and filters panel scope", () => {
    expect(canReleaseClientStateOnPaint(false, { sessions: {} })).toBe(false);
    expect(canReleaseClientStateOnPaint(true, null)).toBe(false);
    expect(canReleaseClientStateOnPaint(true, { sessions: {} })).toBe(true);

    const scope = new Set(["sessions", "currentUser"]);
    expect(
      filterPaintKeysForScope(["sessions", "tasks", "currentUser"], scope),
    ).toEqual(["sessions", "currentUser"]);
    expect(filterPaintKeysForScope(["sessions", "tasks"], undefined)).toEqual([
      "sessions",
      "tasks",
    ]);
  });
});

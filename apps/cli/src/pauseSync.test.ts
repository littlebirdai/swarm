import { describe, it, expect, afterEach } from "bun:test";
import { patchEnv } from "@swarm/test-helpers/patchEnv";

describe("Pause sync environment variable", () => {
  let restoreEnv: (() => void) | undefined;

  afterEach(() => {
    restoreEnv?.();
    restoreEnv = undefined;
  });

  const isSyncPaused = () => process.env.SWARM_PAUSED === "1";

  it("should detect SWARM_PAUSED=1", () => {
    restoreEnv = patchEnv({ SWARM_PAUSED: "1" });
    expect(isSyncPaused()).toBe(true);
  });

  it("should not pause when the env var is unset", () => {
    restoreEnv = patchEnv({ SWARM_PAUSED: undefined });
    expect(isSyncPaused()).toBe(false);
  });

  it("should not pause when the env var is set to a non-1 value", () => {
    restoreEnv = patchEnv({ SWARM_PAUSED: "0" });
    expect(isSyncPaused()).toBe(false);
  });
});

import { describe, it, expect, afterEach } from "bun:test";
import { patchEnv } from "@codecast/test-helpers/patchEnv";

describe("Pause sync environment variable", () => {
  let restoreEnv: (() => void) | undefined;

  afterEach(() => {
    restoreEnv?.();
    restoreEnv = undefined;
  });

  it("should detect CODE_CHAT_SYNC_PAUSED=1", () => {
    restoreEnv = patchEnv({ CODE_CHAT_SYNC_PAUSED: "1" });

    const isSyncPaused = () => {
      return (
        process.env.CODE_CHAT_SYNC_PAUSED === "1" ||
        process.env.CODECAST_PAUSED === "1"
      );
    };

    expect(isSyncPaused()).toBe(true);
  });

  it("should detect CODECAST_PAUSED=1", () => {
    restoreEnv = patchEnv({
      CODE_CHAT_SYNC_PAUSED: undefined,
      CODECAST_PAUSED: "1",
    });

    const isSyncPaused = () => {
      return (
        process.env.CODE_CHAT_SYNC_PAUSED === "1" ||
        process.env.CODECAST_PAUSED === "1"
      );
    };

    expect(isSyncPaused()).toBe(true);
  });

  it("should not pause when both env vars are unset", () => {
    restoreEnv = patchEnv({
      CODE_CHAT_SYNC_PAUSED: undefined,
      CODECAST_PAUSED: undefined,
    });

    const isSyncPaused = () => {
      return (
        process.env.CODE_CHAT_SYNC_PAUSED === "1" ||
        process.env.CODECAST_PAUSED === "1"
      );
    };

    expect(isSyncPaused()).toBe(false);
  });

  it("should not pause when env vars are set to non-1 values", () => {
    restoreEnv = patchEnv({
      CODE_CHAT_SYNC_PAUSED: "0",
      CODECAST_PAUSED: "false",
    });

    const isSyncPaused = () => {
      return (
        process.env.CODE_CHAT_SYNC_PAUSED === "1" ||
        process.env.CODECAST_PAUSED === "1"
      );
    };

    expect(isSyncPaused()).toBe(false);
  });
});

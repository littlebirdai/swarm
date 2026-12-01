import { describe, test, expect, afterEach } from "bun:test";
import { patchEnv } from "@codecast/test-helpers/patchEnv";
import { agentSpawnPath } from "./agentSpawnPath.js";

let restoreEnv: (() => void) | undefined;
afterEach(() => {
  restoreEnv?.();
  restoreEnv = undefined;
});

describe("agentSpawnPath", () => {
  // The regression: launchd hands the daemon this exact PATH, and codex lives in
  // ~/.local/bin. Omitting that entry made a machine WITH codex installed report
  // "Codex is not installed" on every launchd-started daemon.
  test("includes ~/.local/bin under a bare launchd PATH", () => {
    restoreEnv = patchEnv({
      HOME: "/Users/someone",
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    });
    expect(agentSpawnPath().split(":")).toContain("/Users/someone/.local/bin");
  });

  test("user bins outrank the inherited PATH, so a stale system copy can't win", () => {
    restoreEnv = patchEnv({ HOME: "/Users/someone", PATH: "/usr/bin" });
    const parts = agentSpawnPath().split(":");
    expect(parts).toContain("/Users/someone/.local/bin");
    expect(parts.indexOf("/Users/someone/.local/bin")).toBeLessThan(
      parts.indexOf("/usr/bin"),
    );
  });

  test("extra prefixes lead (opencode's private bin)", () => {
    restoreEnv = patchEnv({ HOME: "/Users/someone" });
    expect(agentSpawnPath("/Users/someone/.opencode/bin").split(":")[0]).toBe(
      "/Users/someone/.opencode/bin",
    );
  });

  test("no HOME leaves the system entries intact rather than emitting empties", () => {
    restoreEnv = patchEnv({ HOME: undefined, PATH: "/usr/bin" });
    expect(agentSpawnPath(undefined).split(":")).toEqual([
      "/usr/bin",
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/usr/bin",
    ]);
  });
});

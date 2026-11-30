import { expect, test } from "bun:test";
import { strictStub } from "../test-helpers/strictStub.js";
import { OwnedProfileSet, type OwnedRuntimeProfile } from "./driver.js";

const codex = strictStub<OwnedRuntimeProfile>("codex profile", {
  agent: "codex",
  provider: { agent: "codex", version: "0.153.4" },
  checkVersion: null,
});

function claude(check: OwnedRuntimeProfile["checkVersion"]) {
  return strictStub<OwnedRuntimeProfile>("claude profile", {
    agent: "claude",
    provider: { agent: "claude", version: "2.1.319" },
    checkVersion: check,
  });
}

test("a failed gated() load transitions unready agents to failed and retries on the next check", async () => {
  const logs: string[] = [];
  let loads = 0;
  const set = new OwnedProfileSet(
    [codex],
    async () => {
      loads += 1;
      if (loads === 1) throw new Error("import failed");
      return [
        claude(async () => ({ status: "supported", version: "2.1.326" })),
      ];
    },
    (message) => logs.push(message),
  );
  expect(set.gateState("claude")).toEqual({ status: "unknown" });
  await set.checkVersions(1_000);
  expect(set.ownedAgents()).toEqual(["codex"]);
  expect(set.gateState("claude")).toEqual({
    status: "failed",
    reason: "probe-error",
    detail: "import failed",
  });
  expect(logs.join("\n")).toContain("import failed");
  await set.checkVersions(6_000);
  expect(loads).toBe(2);
  expect(set.ownedAgents()).toEqual(["codex", "claude"]);
  expect(set.gateState("claude")).toEqual({
    status: "supported",
    version: "2.1.326",
  });
});

test("a failed probe retries on a later check while an unsupported probe is not re-probed", async () => {
  let claudeAttempts = 0;
  let codexAttempts = 0;
  const set = new OwnedProfileSet(
    [],
    async () => [
      strictStub<OwnedRuntimeProfile>("codex profile", {
        agent: "codex",
        provider: { agent: "codex", version: "0.153.4" },
        checkVersion: async () => {
          codexAttempts += 1;
          return {
            status: "unsupported",
            reason: "version-too-old",
            version: "0.153.3",
            minVersion: "0.153.4",
          };
        },
      }),
      claude(async () => {
        claudeAttempts += 1;
        if (claudeAttempts === 1)
          return { status: "failed", reason: "timeout" };
        return { status: "supported", version: "2.1.326" };
      }),
    ],
    () => {},
  );
  await set.checkVersions(1_000);
  expect(set.gateState("codex").status).toBe("unsupported");
  expect(set.gateState("claude")).toEqual({
    status: "failed",
    reason: "timeout",
  });
  expect(set.ownedAgents()).toEqual([]);

  await set.checkVersions(2_000);
  expect(claudeAttempts).toBe(1);

  await set.checkVersions(6_000);
  expect(codexAttempts).toBe(1);
  expect(claudeAttempts).toBe(2);
  expect(set.ownedAgents()).toEqual(["claude"]);
  expect(set.gateState("claude")).toEqual({
    status: "supported",
    version: "2.1.326",
  });
});

test("admit catch keeps terminal gate state and clears checking in finally when log throws", async () => {
  let shouldThrow = true;
  const set = new OwnedProfileSet(
    [],
    async () => [
      claude(async () => ({
        status: "unsupported",
        reason: "version-too-old",
        version: "2.1.318",
        minVersion: "2.1.319",
      })),
    ],
    () => {
      if (shouldThrow) {
        shouldThrow = false;
        throw new Error("log sink failed");
      }
    },
  );
  await set.checkVersions(1_000);
  expect(set.gateState("claude").status).toBe("unsupported");
  expect(set.unsupportedAgents()).toHaveLength(1);
  await set.checkVersions(10_000);
  expect(set.gateState("claude").status).toBe("unsupported");
});

test("gateState transitions through unknown, probing, and unsupported", async () => {
  let releaseProbe!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseProbe = resolve;
  });
  const set = new OwnedProfileSet(
    [],
    async () => [
      claude(async () => {
        await gate;
        return {
          status: "unsupported",
          reason: "version-too-old",
          version: "2.1.318",
          minVersion: "2.1.319",
        };
      }),
    ],
    () => {},
  );
  expect(set.gateState("claude")).toEqual({ status: "unknown" });
  const checking = set.checkVersions();
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(set.gateState("claude")).toEqual({ status: "probing" });
  releaseProbe();
  await checking;
  expect(set.gateState("claude")).toEqual({
    status: "unsupported",
    reason: "version-too-old",
    version: "2.1.318",
    minVersion: "2.1.319",
  });
  expect(set.ownedAgents()).toEqual([]);
});

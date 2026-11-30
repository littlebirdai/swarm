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

test("a failed owned Claude load leaves Claude out, keeps Codex, and loads again on the next check", async () => {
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
  await set.checkVersions();
  expect(set.ownedAgents()).toEqual(["codex"]);
  expect(logs.join("\n")).toContain("import failed");
  await set.checkVersions();
  expect(loads).toBe(2);
  expect(set.ownedAgents()).toEqual(["codex", "claude"]);
  expect(set.gateState("claude")).toEqual({
    status: "supported",
    version: "2.1.326",
  });
});

test("gateState transitions through unknown, probing, supported, unsupported, and failed", async () => {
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
  await Promise.resolve();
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

test("a version check that throws leaves that agent out and records failed gate state", async () => {
  const logs: string[] = [];
  const set = new OwnedProfileSet(
    [codex],
    async () => [
      claude(async () => {
        throw new Error("spawn failed");
      }),
    ],
    (message) => logs.push(message),
  );
  await set.checkVersions();
  expect(set.ownedAgents()).toEqual(["codex"]);
  expect(set.gateState("claude")).toEqual({
    status: "failed",
    reason: "probe-error",
    detail: "spawn failed",
  });
  expect(logs.join("\n")).toContain("spawn failed");
});

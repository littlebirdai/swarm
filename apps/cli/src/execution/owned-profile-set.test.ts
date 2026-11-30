import { expect, test } from "bun:test";
import { strictStub } from "../test-helpers/strictStub.js";
import { OwnedProfileSet, type OwnedRuntimeProfile } from "./driver.js";

const codex = strictStub<OwnedRuntimeProfile>("codex profile", {
  agent: "codex",
  checkVersion: null,
});

function claude(check: OwnedRuntimeProfile["checkVersion"]) {
  return strictStub<OwnedRuntimeProfile>("claude profile", {
    agent: "claude",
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
        claude(async () => ({ owned: true, message: "Claude Code matches" })),
      ];
    },
    (message) => logs.push(message),
  );
  await set.checkVersions();
  expect(set.ownedAgents()).toEqual(["codex"]);
  expect(logs.join("\n")).toContain("import failed");
  await set.checkVersions();
  expect(loads).toBe(2);
  expect(set.ownedAgents()).toEqual(["codex", "claude"]);
});

test("a version check that throws leaves that agent out and does not block the runtime", async () => {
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
  expect(logs.join("\n")).toContain("spawn failed");
});

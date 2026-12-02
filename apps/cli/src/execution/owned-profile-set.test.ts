import { until } from "../../../../tests/codex-driver-parity/peers.js";
import { afterEach, expect, spyOn, test } from "bun:test";
import { strictStub } from "../test-helpers/strictStub.js";
import { OwnedProfileSet, type OwnedRuntimeProfile } from "./driver.js";

let clock: ReturnType<typeof spyOn<typeof performance, "now">> | undefined;
afterEach(() => {
  clock?.mockRestore();
  clock = undefined;
});
function at(time: number): void {
  clock ??= spyOn(performance, "now");
  clock.mockReturnValue(time);
}

const codex = strictStub<OwnedRuntimeProfile>("codex profile", {
  agent: "codex",
  provider: { agent: "codex", version: "0.153.4" },
  checkVersion: null,
  versionStamp: undefined,
});

function claude(check: OwnedRuntimeProfile["checkVersion"]) {
  return strictStub<OwnedRuntimeProfile>("claude profile", {
    agent: "claude",
    provider: { agent: "claude", version: "2.1.319" },
    checkVersion: check,
    versionStamp: undefined,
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
  at(1_000);
  await set.checkVersions();
  expect(set.ownedAgents()).toEqual(["codex"]);
  expect(set.gateState("claude")).toEqual({
    status: "failed",
    reason: "probe-error",
    detail: "import failed",
  });
  expect(set.agentStatuses()).toContainEqual({
    agent: "claude",
    status: "failed",
    message: "import failed",
  });
  expect(logs.join("\n")).toContain("import failed");
  at(6_000);
  await set.checkVersions();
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
        versionStamp: undefined,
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
  at(1_000);
  await set.checkVersions();
  expect(set.gateState("codex").status).toBe("unsupported");
  expect(set.gateState("claude")).toEqual({
    status: "failed",
    reason: "timeout",
  });
  expect(set.ownedAgents()).toEqual([]);

  at(2_000);
  await set.checkVersions();
  expect(claudeAttempts).toBe(1);

  at(6_000);
  await set.checkVersions();
  expect(codexAttempts).toBe(1);
  expect(claudeAttempts).toBe(2);
  expect(set.ownedAgents()).toEqual(["claude"]);
  expect(set.gateState("claude")).toEqual({
    status: "supported",
    version: "2.1.326",
  });
});

test("the gate clears a completed unsupported probe", async () => {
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
    () => {},
  );
  at(1_000);
  await set.checkVersions();
  expect(set.gateState("claude").status).toBe("unsupported");
  expect(
    set.agentStatuses().filter(({ status }) => status === "unsupported"),
  ).toHaveLength(1);
  at(10_000);
  await set.checkVersions();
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

test("replacing the installed executable rechecks supported and unsupported versions", async () => {
  let stamp = "good-install";
  const set = new OwnedProfileSet(
    [],
    async () => [
      strictStub<OwnedRuntimeProfile>("claude profile", {
        agent: "claude",
        provider: { agent: "claude", version: "2.1.319" },
        versionStamp: () => stamp,
        checkVersion: async () =>
          stamp === "downgrade"
            ? {
                status: "unsupported",
                reason: "version-too-old",
                minVersion: "2.1.319",
                version: "2.1.318",
              }
            : { status: "supported", version: "2.1.326" },
      }),
    ],
    () => {},
  );
  await set.checkVersions();
  expect(set.ownedAgents()).toEqual(["claude"]);
  stamp = "downgrade";
  await set.checkVersions();
  expect(set.ownedAgents()).toEqual([]);
  stamp = "upgrade";
  await set.checkVersions();
  expect(set.ownedAgents()).toEqual(["claude"]);
});

test("discard a probe which settled for a replaced executable", async () => {
  let stamp = "old";
  const entered = Promise.withResolvers<void>();
  const first =
    Promise.withResolvers<
      Awaited<ReturnType<NonNullable<OwnedRuntimeProfile["checkVersion"]>>>
    >();
  const second = Promise.withResolvers<void>();
  const set = new OwnedProfileSet(
    [
      {
        ...claude(async () => {
          if (stamp === "old") {
            entered.resolve();
            return first.promise;
          }
          second.resolve();
          return { status: "supported", version: "2.1.327" };
        }),
        versionStamp: () => stamp,
      },
    ],
    async () => [],
    () => {},
  );
  const pending = set.checkVersions();
  try {
    await entered.promise;
    stamp = "new";
    first.resolve({ status: "supported", version: "2.1.326" });
    await pending;
    expect(set.gateState("claude").status).toBe("unknown");
    await second.promise;
    await set.checkVersions();
    expect(set.gateState("claude")).toEqual({
      status: "supported",
      version: "2.1.327",
    });
  } finally {
    set.stop();
  }
});

test("stop aborts a probe and ignores its late result", async () => {
  const entered = Promise.withResolvers<AbortSignal>();
  const set = new OwnedProfileSet(
    [
      claude(async (signal) => {
        entered.resolve(signal);
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        return { status: "supported", version: "2.1.326" };
      }),
    ],
    async () => [],
    () => {},
  );
  const checking = set.checkVersions();
  const signal = await entered.promise;
  set.stop();
  expect(signal.aborted).toBe(true);
  await checking;
  expect(set.gateState("claude")).toEqual({ status: "unknown" });
  expect(set.ownedAgents()).toEqual([]);
});

test("a selected profile refuses to launch after its executable stamp changes", async () => {
  let stamp = "checked";
  let launches = 0;
  const set = new OwnedProfileSet(
    [
      {
        ...claude(async () => ({ status: "supported", version: "2.1.326" })),
        versionStamp: () => stamp,
        command: () => {
          launches++;
          return ["claude"];
        },
      },
    ],
    async () => [],
    () => {},
  );
  try {
    await set.checkVersions();
    const profile = set.select({
      target: { requestedAgent: "claude", transport: "sdk" },
      requiredCapabilities: ["steer-baton-v1"],
    } as never);
    expect(profile).toBeDefined();
    stamp = "replaced";
    expect(() => profile!.command()).toThrow(
      "installed Claude version changed",
    );
    expect(launches).toBe(0);
  } finally {
    set.stop();
  }
});

test("both agents can fail without waiting on the other agent's probe", async () => {
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const set = new OwnedProfileSet(
    [
      {
        ...codex,
        checkVersion: async () => {
          await second.promise;
          return { status: "failed", reason: "missing" };
        },
      },
      claude(async () => {
        await first.promise;
        return { status: "failed", reason: "timeout" };
      }),
    ],
    async () => [],
    () => {},
  );
  try {
    const checking = set.checkVersions();
    second.resolve();
    await until(
      () => set.gateState("codex").status === "failed",
      "Codex settles independently",
    );
    expect(set.gateState("claude").status).toBe("probing");
    first.resolve();
    await checking;
    expect(set.agentStatuses()).toMatchObject([
      { agent: "codex", status: "failed" },
      { agent: "claude", status: "failed" },
      { agent: "grok", status: "probing" },
      { agent: "antigravity", status: "probing" },
    ]);
  } finally {
    set.stop();
  }
});

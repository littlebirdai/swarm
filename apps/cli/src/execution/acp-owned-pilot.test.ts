import { expect, test } from "bun:test";
import {
  OWNED_RUNTIMES,
  type ReadyBinding,
} from "@codecast/agent-clients/executionBinding";
import { pollUntil } from "../test-helpers/pollUntil.js";
import { acpFixture } from "./acp-owned-fixture.js";
import { acpCheckpointOf, acpOwnedProfile } from "./acp-owned-profile.js";

const testTimeoutMs = 20_000;

async function deliver(
  f: ReturnType<typeof acpFixture>,
  runtime: ReturnType<ReturnType<typeof acpFixture>["launch"]>["runtime"],
  id: number,
  text: string,
) {
  f.enqueue(id, text);
  await runtime.processWorkUpdate([f.item(id)]);
  await pollUntil(
    () =>
      f.settlements.some(
        (settle) =>
          settle.delivery_id === `delivery-${id}` &&
          settle.outcome === "applied",
      ),
    `delivery-${id} settles as applied`,
    { ms: 15_000, progress: () => f.events.length },
  );
}

test(
  "an enrolled Antigravity launch becomes an owned run on the ACP rail",
  async () => {
    const f = acpFixture();
    try {
      const { runtime } = f.launch("boot");
      await runtime.start();

      expect(f.registrations[0]).toMatchObject({
        agent_statuses: [
          { agent: "codex", status: "probing" },
          { agent: "claude", status: "probing" },
          { agent: "grok", status: "probing" },
          { agent: "antigravity", status: "probing" },
        ],
      });
      const statuses = f.registrations.at(-1)?.agent_statuses;
      expect(statuses).toContainEqual({
        agent: "antigravity",
        status: "owned",
      });
      expect(statuses).toContainEqual(
        expect.objectContaining({ agent: "grok", status: "failed" }),
      );
      const binding = f.binding();
      expect(binding).toMatchObject({
        actualAgent: "antigravity",
        transport: "acp",
      });
      expect(binding!.handle).toStartWith(
        OWNED_RUNTIMES.antigravity.checkpointPrefix,
      );
      await pollUntil(() => f.launches().length >= 1, "the ACP agent starts");
      expect(f.launches()[0]).toMatchObject({
        mode: "new",
        sessionId: binding!.runtimeId,
      });
      expect(f.bound).toContainEqual(
        expect.objectContaining({
          conversationId: f.conversationId,
          sessionId: binding!.runtimeId,
        }),
      );
      expect(f.events[0]).toMatchObject({
        kind: "session.started",
        seq: 1,
        body: { provider: "antigravity" },
      });
    } finally {
      await f.dispose();
    }
  },
  testTimeoutMs,
);

test(
  "a fenced message reaches the owned ACP run and settles with a receipt",
  async () => {
    const f = acpFixture();
    try {
      const { runtime } = f.launch("boot");
      await runtime.start();
      await deliver(f, runtime, 1, "hello agy");

      expect(f.writes().map((write) => write.text)).toEqual(["hello agy"]);
      expect(f.events).toContainEqual(
        expect.objectContaining({
          kind: "receipt",
          body: expect.objectContaining({ delivery_id: "delivery-1" }),
        }),
      );
      expect(f.events).toContainEqual(
        expect.objectContaining({
          kind: "message.assistant",
          body: expect.objectContaining({ text: "echo: hello agy" }),
        }),
      );
    } finally {
      await f.dispose();
    }
  },
  testTimeoutMs,
);

test(
  "an ACP permission request goes through the approval policy and the answer reaches the agent",
  async () => {
    const f = acpFixture("match", "allow");
    try {
      const { runtime } = f.launch("boot");
      await runtime.start();
      await deliver(f, runtime, 1, "please run a command");
      await pollUntil(() => f.answers().length === 1, "the agent is answered");

      expect(f.answers()[0]).toMatchObject({ optionId: "allow" });
      expect(f.decisions[0]).toMatchObject({
        tool_name: "Bash",
        kind: "permission",
        fenced_prompt_id: expect.any(String),
      });
      expect(f.events).toContainEqual(
        expect.objectContaining({ kind: "prompt.settled" }),
      );
    } finally {
      await f.dispose();
    }
  },
  testTimeoutMs,
);

test(
  "a daemon restart reloads the owned ACP session from its checkpoint",
  async () => {
    const f = acpFixture();
    try {
      const first = f.launch("boot");
      await first.runtime.start();
      await deliver(f, first.runtime, 1, "before restart");
      const sessionId = f.binding()!.runtimeId;
      await first.runtime.stop();

      f.restartBoot("restarted-boot");
      const second = f.launch("restarted-boot");
      await second.runtime.start();
      await deliver(f, second.runtime, 2, "after restart");

      expect(f.launches().at(-1)).toMatchObject({ mode: "load", sessionId });
      expect(f.writes().map((write) => write.text)).toEqual([
        "before restart",
        "after restart",
      ]);
      expect(
        f.events.filter((event) => event.kind === "session.started"),
      ).toHaveLength(1);
    } finally {
      await f.dispose();
    }
  },
  testTimeoutMs,
);

test(
  "an ACP install at another version is reported unsupported and never launched",
  async () => {
    const f = acpFixture("mismatch");
    try {
      const { pilot, runtime } = f.launch("boot");
      await runtime.start();
      expect(f.registrations.at(-1)?.agent_statuses).toContainEqual(
        expect.objectContaining({
          agent: "antigravity",
          status: "unsupported",
        }),
      );
      expect(pilot.ownedAgents()).not.toContain("antigravity");
      expect(pilot.pilotFor(f.request)).toBeUndefined();
      expect(f.launches()).toEqual([]);
    } finally {
      await f.dispose();
    }
  },
  testTimeoutMs,
);

function bindingWith(handle: string, runtimeId = "session-a"): ReadyBinding {
  return {
    conversationId: "conversation",
    epoch: 1,
    requestedAgent: "grok",
    actualAgent: "grok",
    transport: "acp",
    handle,
    runtimeId,
    ownerDeviceId: "device",
    daemonBootId: "boot",
    operationId: "start",
    appliedConfigurationRevision: 1,
    protocolVersion: 1,
    capabilities: [],
  };
}

test("an ACP checkpoint must name the binding's session under its agent's prefix", () => {
  const prefix = OWNED_RUNTIMES.grok.checkpointPrefix;
  expect(
    acpCheckpointOf(bindingWith(`${prefix}{"sessionId":"session-a"}`)),
  ).toEqual({ sessionId: "session-a" });
  expect(() =>
    acpCheckpointOf(bindingWith(`${prefix}{"sessionId":"session-b"}`)),
  ).toThrow("Invalid owned ACP checkpoint");
  expect(() =>
    acpCheckpointOf(
      bindingWith(
        `${OWNED_RUNTIMES.antigravity.checkpointPrefix}{"sessionId":"session-a"}`,
      ),
    ),
  ).toThrow("Invalid owned ACP checkpoint");
});

test("the Grok profile launches `grok agent stdio` and resumes its checkpoint session", async () => {
  const profile = acpOwnedProfile({ agent: "grok", versionTimeoutMs: 1_000 });
  expect(profile.command()).toEqual(["grok", "agent", "stdio"]);
  expect(profile.isolation).toBe("acp");
  const prefix = OWNED_RUNTIMES.grok.checkpointPrefix;
  const reopen = await profile.reopen(
    bindingWith(`${prefix}{"sessionId":"session-a"}`),
    {
      target: {
        conversationId: "conversation",
        epoch: 1,
        requestedAgent: "grok",
        transport: "acp",
        projectPath: "/fixture",
      },
      ownerDeviceId: "device",
      daemonBootId: "boot",
      protocolVersion: 1,
      requiredCapabilities: [],
      configuration: { revision: 1 },
      trigger: "start-session",
    },
  );
  expect(reopen).toEqual({
    checkpoint: "session-a",
    resume: true,
    cwd: "/fixture",
  });
});

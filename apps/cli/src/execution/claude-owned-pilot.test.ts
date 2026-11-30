import { expect, test } from "bun:test";
import { OWNED_RUNTIMES } from "@codecast/agent-clients/executionBinding";
import { pollUntil } from "../test-helpers/pollUntil.js";
import { claudeFixture } from "./claude-owned-fixture.js";

const testTimeoutMs = 20_000;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function deliver(
  f: ReturnType<typeof claudeFixture>,
  runtime: ReturnType<ReturnType<typeof claudeFixture>["launch"]>["runtime"],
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
  "an enrolled Claude launch becomes an owned run on the Claude SDK dialect",
  async () => {
    const f = claudeFixture();
    try {
      const { runtime } = f.launch("boot");
      await runtime.start();

      expect(f.registrations).toEqual([
        expect.objectContaining({ owned_agents: ["claude"] }),
      ]);
      const binding = f.binding();
      expect(binding).toMatchObject({
        actualAgent: "claude",
        transport: "sdk",
      });
      expect(binding!.handle).toStartWith(
        OWNED_RUNTIMES.claude.checkpointPrefix,
      );
      await pollUntil(() => f.launches().length === 1, "Claude starts once");
      expect(f.launches()).toEqual([
        expect.objectContaining({
          mode: "session-id",
          sessionId: binding!.runtimeId,
        }),
      ]);
      expect(f.events[0]).toMatchObject({
        kind: "session.started",
        seq: 1,
        body: { provider: "claude" },
      });
    } finally {
      await f.dispose();
    }
  },
  testTimeoutMs,
);

test(
  "a fenced message reaches the owned Claude run through the adapter and settles with a receipt",
  async () => {
    const f = claudeFixture();
    try {
      const { runtime } = f.launch("boot");
      await runtime.start();
      await deliver(f, runtime, 1, "hello claude");

      expect(f.writes()).toEqual([
        expect.objectContaining({
          type: "user",
          message: { role: "user", content: "hello claude" },
        }),
      ]);
      expect(f.events).toContainEqual(
        expect.objectContaining({
          kind: "message.user",
          body: expect.objectContaining({ delivery_id: "delivery-1" }),
        }),
      );
      expect(f.events).toContainEqual(
        expect.objectContaining({
          kind: "receipt",
          body: expect.objectContaining({ delivery_id: "delivery-1" }),
        }),
      );
      expect(f.events).toContainEqual(
        expect.objectContaining({
          kind: "message.assistant",
          body: expect.objectContaining({ text: "echo: hello claude" }),
        }),
      );
      expect(
        f.settlements
          .filter((settle) => settle.delivery_id === "delivery-1")
          .map((settle) => settle.outcome),
      ).toEqual(["in_doubt", "applied"]);
      expect(f.settlements.at(-1)).toMatchObject({
        resolution_evidence: expect.stringContaining(
          '"delivery_id":"delivery-1"',
        ),
      });
    } finally {
      await f.dispose();
    }
  },
  testTimeoutMs,
);

test(
  "a daemon restart ends the owned Claude run and the next boot resumes it from its checkpoint",
  async () => {
    const f = claudeFixture();
    try {
      const first = f.launch("boot");
      await first.runtime.start();
      await deliver(f, first.runtime, 1, "before restart");
      const [started] = f.launches();
      const sessionId = f.binding()!.runtimeId;

      await first.runtime.stop();
      expect(f.released).toEqual(["lease-1"]);
      await pollUntil(
        () => !alive(started!.pid),
        "the owned Claude process ends",
      );

      f.restartBoot("restarted-boot");
      const second = f.launch("restarted-boot");
      await second.runtime.start();
      await pollUntil(() => f.launches().length === 2, "Claude resumes once");
      expect(f.launches()[1]).toMatchObject({ mode: "resume", sessionId });

      await deliver(f, second.runtime, 2, "after restart");
      expect(f.writes().map((write) => write.message.content)).toEqual([
        "before restart",
        "after restart",
      ]);
      expect(
        f.settlements.filter((settle) => settle.outcome === "applied"),
      ).toHaveLength(2);
      expect(
        f.events.filter((event) => event.kind === "session.started"),
      ).toHaveLength(1);
    } finally {
      await f.dispose();
    }
  },
  testTimeoutMs,
);

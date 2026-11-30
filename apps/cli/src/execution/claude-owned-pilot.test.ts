import { expect, test } from "bun:test";
import { OWNED_RUNTIMES } from "@codecast/agent-clients/executionBinding";
import { echoCandidatesOf } from "../deliveryEchoLedger.js";
import { parseSessionFile } from "../parser.js";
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

      expect(f.registrations[0]).toMatchObject({
        registration_seq: 1,
        agent_statuses: [
          { agent: "codex", status: "probing" },
          { agent: "claude", status: "probing" },
        ],
      });
      expect(f.registrations.at(-1)?.agent_statuses).toContainEqual({
        agent: "claude",
        status: "owned",
      });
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
  "an installed downgrade leaves the current owned Claude child delivering messages",
  async () => {
    const f = claudeFixture();
    try {
      const { pilot, runtime } = f.launch("boot");
      await runtime.start();
      await deliver(f, runtime, 1, "before downgrade");
      const launches = f.launches();
      f.downgrade();
      await pilot.checkVersions();
      expect(pilot.gateState("claude").status).toBe("unsupported");

      await deliver(f, runtime, 2, "after downgrade");
      expect(f.launches()).toEqual(launches);
      expect(f.released).toEqual([]);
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

for (const version of ["mismatch", "missing", "hang"] as const)
  test(
    `a Claude install whose version check ends in ${version} is not reported as owned`,
    async () => {
      const f = claudeFixture(version);
      try {
        const { pilot, runtime } = f.launch("boot");
        await runtime.start();
        expect(f.registrations.at(-1)?.agent_statuses).toContainEqual(
          expect.objectContaining({
            agent: "claude",
            status: version === "mismatch" ? "unsupported" : "failed",
          }),
        );
        expect(pilot.ownedAgents()).not.toContain("claude");
        expect(pilot.pilotFor(f.request)).toBeUndefined();
        expect(f.launches()).toEqual([]);
        expect(pilot.gateState("claude").status).toBe(
          version === "mismatch" ? "unsupported" : "failed",
        );
      } finally {
        await f.dispose();
      }
    },
    testTimeoutMs,
  );

test(
  "a newer Claude install (2.1.326) is reported as owned and runs fenced",
  async () => {
    const f = claudeFixture("newer");
    try {
      const { pilot, runtime } = f.launch("boot");
      await runtime.start();
      expect(pilot.ownedAgents()).toContain("claude");
      expect(pilot.gateState("claude")).toEqual({
        status: "supported",
        version: "2.1.326",
      });
      await deliver(f, runtime, 1, "hello newer");
      expect(f.settlements).toContainEqual(
        expect.objectContaining({ outcome: "applied" }),
      );
    } finally {
      await f.dispose();
    }
  },
  testTimeoutMs,
);

test(
  "a failed owned Claude open sets session_error and stopped status",
  async () => {
    const f = claudeFixture("init-too-old");
    try {
      const { runtime } = f.launch("boot");
      await runtime.start();
      expect(f.sessionErrors.at(-1)).toContain("2.1.318");
      expect(f.statuses).toContain("stopped");
    } finally {
      await f.dispose();
    }
  },
  testTimeoutMs,
);

test(
  "a tool call of an owned Claude session reaches the conversation once, from the Claude transcript",
  async () => {
    const f = claudeFixture();
    try {
      const { runtime } = f.launch("boot");
      await runtime.start();
      await deliver(f, runtime, 1, "tool:pwd");
      const sessionId = f.binding()!.runtimeId;

      expect(f.bound).toEqual([
        {
          conversationId: f.conversationId,
          sessionId,
          cwd: f.request.target.projectPath,
        },
      ]);
      expect(f.events).toContainEqual(
        expect.objectContaining({
          kind: "tool.call",
          body: expect.objectContaining({ call_id: "toolu_fixture" }),
        }),
      );
      const synced = [
        ...f.displayed,
        ...parseSessionFile(f.transcript(sessionId)),
      ];
      const calls = synced.flatMap(
        (message) =>
          (message as { toolCalls?: { id: string; name: string }[] })
            .toolCalls ?? [],
      );
      expect(calls).toEqual([
        expect.objectContaining({ id: "toolu_fixture", name: "Bash" }),
      ]);
      expect(f.displayed).toEqual([]);
    } finally {
      await f.dispose();
    }
  },
  testTimeoutMs,
);

test(
  "the transcript line of an owned Claude delivery carries the delivery id that the server pairs",
  async () => {
    const f = claudeFixture();
    try {
      const { runtime } = f.launch("boot");
      await runtime.start();
      await deliver(f, runtime, 1, "list   the files");
      const sessionId = f.binding()!.runtimeId;
      const turns = echoCandidatesOf(parseSessionFile(f.transcript(sessionId)));
      const stamped = f.echoes.stamp(f.conversationId, turns);
      expect(
        stamped
          .filter((turn) => turn.role === "user" && turn.deliveryIds)
          .map((turn) => turn.deliveryIds),
      ).toEqual([["delivery-1"]]);
    } finally {
      await f.dispose();
    }
  },
  testTimeoutMs,
);

test(
  "a Claude question waits for the person, with no deny and no second card",
  async () => {
    const f = claudeFixture();
    try {
      const { runtime } = f.launch("boot");
      await runtime.start();
      await deliver(f, runtime, 1, "ask:Which color?");
      await pollUntil(
        () => f.statuses.includes("permission_blocked"),
        "the session waits for the question",
        { ms: 10_000 },
      );
      expect(f.responses()).toEqual([]);
      expect(JSON.stringify(f.cardMessages)).not.toContain("AskUserQuestion");
    } finally {
      await f.dispose();
    }
  },
  testTimeoutMs,
);

test(
  "a /clear moves the owned Claude run to the new session id across a restart",
  async () => {
    const f = claudeFixture();
    try {
      const first = f.launch("boot");
      await first.runtime.start();
      await deliver(f, first.runtime, 1, "/clear");
      const original = f.binding()!.runtimeId;
      await pollUntil(
        () => f.bound.some(({ sessionId }) => sessionId !== original),
        "the new Claude transcript is bound",
        { ms: 10_000 },
      );
      const rotated = f.bound.at(-1)!.sessionId;
      expect(f.bound.at(-1)).toEqual({
        conversationId: f.conversationId,
        sessionId: rotated,
        cwd: f.request.target.projectPath,
      });
      await deliver(f, first.runtime, 2, "after clear");
      expect(f.transcript(rotated)).toContain("after clear");
      await first.runtime.stop();

      f.restartBoot("restarted-boot");
      const second = f.launch("restarted-boot");
      await second.runtime.start();
      await pollUntil(() => f.launches().length === 2, "Claude resumes once");
      expect(f.launches()[1]).toMatchObject({
        mode: "resume",
        sessionId: rotated,
      });
    } finally {
      await f.dispose();
    }
  },
  testTimeoutMs,
);

test(
  "a failed Claude turn shows its error on the session",
  async () => {
    const f = claudeFixture();
    try {
      const { runtime } = f.launch("boot");
      await runtime.start();
      await deliver(f, runtime, 1, "fail:the model is overloaded");
      await pollUntil(
        () => f.sessionErrors.includes("the model is overloaded"),
        "the turn error reaches the session",
        { ms: 10_000 },
      );
      expect(f.statuses).toContain("stopped");
    } finally {
      await f.dispose();
    }
  },
  testTimeoutMs,
);

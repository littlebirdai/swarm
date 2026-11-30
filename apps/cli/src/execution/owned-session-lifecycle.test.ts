import { expect, test } from "bun:test";
import { handleSessionInputCommand } from "../daemon-commands/session-input.js";
import type {
  CommandOutcome,
  DaemonCommandDeps,
} from "../daemon-commands/dependencies.js";
import { pollUntil } from "../test-helpers/pollUntil.js";
import { strictStub } from "../test-helpers/strictStub.js";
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

function escapeDeps(
  runtime: ReturnType<ReturnType<typeof claudeFixture>["launch"]>["runtime"],
  logs: string[],
) {
  return {
    ...strictStub<Parameters<typeof handleSessionInputCommand>[0]>(
      "escapeDeps",
    ),
    interruptOwnedSession: (
      conversationId: string,
      request: Parameters<typeof runtime.interruptConversation>[1],
    ) => runtime.interruptConversation(conversationId, request),
    latestInjectionTsFor: () => null,
    log: (message: string) => logs.push(message),
    logConvexFailure: () => {},
    syncServiceRef: null,
  } as unknown as Parameters<typeof handleSessionInputCommand>[0];
}

test(
  "killing an owned session ends the process and does not respawn while omitted from work",
  async () => {
    const f = claudeFixture();
    try {
      const { runtime } = f.launch("boot");
      await runtime.start();
      await deliver(f, runtime, 1, "before kill");
      const [started] = f.launches();
      expect(started).toBeDefined();

      runtime.forgetConversation(f.conversationId);
      await runtime.processWorkUpdate([]);
      await pollUntil(() => !alive(started!.pid), "killed owned process exits");

      await runtime.processWorkUpdate([]);
      await runtime.processWorkUpdate([]);
      expect(f.launches()).toHaveLength(1);
    } finally {
      await f.dispose();
    }
  },
  testTimeoutMs,
);

test(
  "Escape interrupts the named active turn and is a no-op once the turn has ended or changed",
  async () => {
    const f = claudeFixture();
    try {
      const { runtime } = f.launch("boot");
      await runtime.start();

      f.enqueue(1, "ask:wait for interrupt");
      await runtime.processWorkUpdate([f.item(1)]);
      await pollUntil(
        () => f.events.some((event) => event.kind === "turn.started"),
        "first turn opens",
        { ms: 15_000 },
      );
      const firstTurn = f.events.find(
        (event) => event.kind === "turn.started",
      )!.turn!;

      const logs: string[] = [];
      const deps = escapeDeps(runtime, logs);

      const firstOutcome: CommandOutcome = {};
      await handleSessionInputCommand(
        deps,
        firstOutcome,
        "escape",
        JSON.stringify({
          conversation_id: f.conversationId,
          run: 1,
          turn: firstTurn,
          pressed_at: Date.now(),
        }),
      );
      expect(firstOutcome.result).toBe("escape_interrupted");
      expect(firstOutcome.error).toBeUndefined();
      await pollUntil(
        () =>
          f.events.some(
            (event) => event.kind === "turn.ended" && event.turn === firstTurn,
          ),
        "interrupted turn ends",
        { ms: 15_000 },
      );
      expect(f.interrupts()).toHaveLength(1);

      const repeatOutcome: CommandOutcome = {};
      await handleSessionInputCommand(
        deps,
        repeatOutcome,
        "escape",
        JSON.stringify({
          conversation_id: f.conversationId,
          run: 1,
          turn: firstTurn,
          pressed_at: Date.now(),
        }),
      );
      expect(repeatOutcome.result).toBe("escape_no_active_turn");
      expect(repeatOutcome.error).toBeUndefined();
      expect(f.interrupts()).toHaveLength(1);

      f.enqueue(2, "ask:second turn stays alive");
      await runtime.processWorkUpdate([f.item(2)]);
      await pollUntil(
        () =>
          f.events.filter((event) => event.kind === "turn.started").length ===
          2,
        "second turn opens",
        { ms: 15_000 },
      );

      const staleOutcome: CommandOutcome = {};
      await handleSessionInputCommand(
        deps,
        staleOutcome,
        "escape",
        JSON.stringify({
          conversation_id: f.conversationId,
          run: 1,
          turn: firstTurn,
          pressed_at: Date.now(),
        }),
      );
      expect(staleOutcome.result).toBe("escape_no_active_turn");
      expect(staleOutcome.error).toBeUndefined();
      expect(f.interrupts()).toHaveLength(1);
    } finally {
      await f.dispose();
    }
  },
  testTimeoutMs,
);

test(
  "a restart resumes a killed owned session from its checkpoint via resumeGeneration",
  async () => {
    const f = claudeFixture();
    try {
      const { runtime } = f.launch("boot");
      await runtime.start();
      await deliver(f, runtime, 1, "before kill");
      const [started] = f.launches();
      const sessionId = f.binding()!.runtimeId;

      runtime.forgetConversation(f.conversationId);
      await runtime.processWorkUpdate([]);
      await pollUntil(() => !alive(started!.pid), "killed owned process exits");

      await runtime.processWorkUpdate([{ ...f.item(1), resumeGeneration: 1 }]);
      await pollUntil(
        () => f.launches().length === 2,
        "owned session resumes from checkpoint",
        { ms: 15_000 },
      );
      expect(f.launches()[1]).toMatchObject({ mode: "resume", sessionId });

      await deliver(f, runtime, 2, "after owned restart");
      expect(f.writes().map((write) => write.message.content)).toEqual([
        "before kill",
        "after owned restart",
      ]);
    } finally {
      await f.dispose();
    }
  },
  testTimeoutMs,
);

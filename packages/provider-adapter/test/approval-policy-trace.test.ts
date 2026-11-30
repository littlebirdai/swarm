import { expect, test } from "bun:test";
import type { ProviderOwnedSession } from "../src";
import { codexApprovalHook } from "../src/app-server-hooks";
import { requireOpened } from "./provider-fixture";
import {
  answer,
  answerOutcome,
  approval,
  fixture,
  installAppServerFixtureHooks,
  steer,
  threadId,
  turn,
} from "./app-server-fixture";

installAppServerFixtureHooks();

const subThread = "codex-sub-agent-thread";
const subTurn = "sub-agent-turn-1";
const subThreadStarted = {
  method: "thread/started",
  params: {
    thread: {
      id: subThread,
      source: { subAgent: { thread_spawn: { parent_thread_id: threadId } } },
    },
  },
};

test("LX1: the launch flag contains the hook and its trust record", () => {
  const command = "printf '%s' '{}'";
  expect(Bun.TOML.parse(codexApprovalHook(command))).toEqual({
    hooks: {
      PreToolUse: [
        {
          matcher: "*",
          hooks: [{ type: "command", command, timeout: 60 }],
        },
      ],
      state: {
        "/<session-flags>/config.toml:pre_tool_use:0:0": {
          trusted_hash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
        },
      },
    },
  });
});

async function withSession(
  run: (
    session: ProviderOwnedSession,
    fake: ReturnType<typeof fixture>,
    events: AsyncIterator<unknown>,
  ) => Promise<void>,
) {
  const fake = fixture();
  const { session } = requireOpened(await fake.client.start(fake.spec));
  try {
    const events = session.events[Symbol.asyncIterator]();
    await session.steer(steer);
    await events.next();
    await run(session, fake, events);
  } finally {
    await session.close();
  }
}

const answerFor = (id: string) => ({
  ...answer,
  expected: { ...answer.expected, prompt_id: `1:app-server:string:${id}` },
});

const rejectedCode = (fake: ReturnType<typeof fixture>) =>
  (
    fake.observed().find((entry) => entry.action === "rejected")?.message
      .error as { code?: number } | undefined
  )?.code;

test("an approval from a thread no thread/started mapped is rejected", async () => {
  await withSession(async (_session, fake) => {
    await fake.wrote({ frame: approval(subThread, subTurn, "sub-approval") });
    await fake.waitObserved((items) =>
      items.some((entry) => entry.action === "rejected"),
    );
    expect(rejectedCode(fake)).toBe(-32602);
  });
});

test("LX5: a sub-agent's turn/completed leaves the parent's turn open", async () => {
  await withSession(async (session, fake, events) => {
    await fake.wrote({ frame: subThreadStarted });
    await fake.wrote({
      frame: {
        method: "turn/completed",
        params: {
          threadId: subThread,
          turn: { id: subTurn, items: [], status: "completed" },
        },
      },
    });
    await fake.wrote({ frame: approval(threadId, turn, "parent-approval") });
    expect((await events.next()).value).toMatchObject({
      kind: "prompt.opened",
      turn,
    });
    expect(await session.answer(answerFor("parent-approval"))).toEqual(
      answerOutcome,
    );
  });
});

test("LX5: an approval from a mapped sub-agent thread opens on the parent turn", async () => {
  await withSession(async (session, fake, events) => {
    await fake.wrote({ frame: subThreadStarted });
    await fake.wrote({ frame: approval(subThread, subTurn, "sub-approval") });
    expect((await events.next()).value).toMatchObject({
      kind: "prompt.opened",
      turn,
      body: { prompt_id: "1:app-server:string:sub-approval" },
    });
    expect(await session.answer(answerFor("sub-approval"))).toEqual(
      answerOutcome,
    );
  });
});

test("LX5: a sub-agent can register its own child through a tool item", async () => {
  await withSession(async (_session, fake, events) => {
    const child = "nested-sub-agent";
    await fake.wrote({ frame: subThreadStarted });
    await fake.wrote({
      frame: {
        method: "item/started",
        params: {
          threadId: subThread,
          turnId: subTurn,
          item: {
            id: "spawn",
            type: "collabAgentToolCall",
            tool: "spawnAgent",
            status: "inProgress",
            senderThreadId: subThread,
            receiverThreadIds: [child],
          },
        },
      },
    });
    await fake.wrote({
      frame: approval(child, "child-turn", "child-approval"),
    });
    expect((await events.next()).value).toMatchObject({
      kind: "prompt.opened",
      turn,
      body: { prompt_id: "1:app-server:string:child-approval" },
    });
  });
});

test("LX9: a foreign permission hook refuses future turns without closing the transport", async () => {
  const fake = fixture({ FIXTURE_FOREIGN_HOOK: "1" });
  const { session } = requireOpened(await fake.client.start(fake.spec));
  try {
    const refusal = {
      status: "refused",
      code: "foreign-permission-hook",
      message:
        "A Codex PermissionRequest hook in /user/hooks.json could approve calls without asking you, so Swarm will not run Codex here.",
    } as const;
    expect(await session.steer(steer)).toEqual(refusal);
    expect(await session.steer({ ...steer, delivery_id: "next" })).toEqual(
      refusal,
    );
    expect(fake.observed().some((entry) => entry.action === "steer")).toBe(
      false,
    );
    expect(session.processGone?.()).toBe(false);
  } finally {
    await session.close();
  }
});

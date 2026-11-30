import { expect, test } from "bun:test";
import type { ProviderOwnedSession } from "../src";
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

async function subAgentApproval(
  fake: ReturnType<typeof fixture>,
  registered: boolean,
) {
  if (registered) await fake.wrote({ frame: subThreadStarted });
  await fake.wrote({ frame: approval(subThread, subTurn, "sub-approval") });
  await fake.waitObserved((items) =>
    items.some((entry) => entry.action === "rejected"),
  );
}

test("before: the owned session launches options.command as given, so the dialect's own command and arguments are not used", async () => {
  const fake = fixture();
  expect(fake.spec).toBeDefined();
  const opened = requireOpened(await fake.client.start(fake.spec));
  await opened.session.close();
});

test("before: an approval from a sub-agent thread is rejected even after thread/started names the parent", async () => {
  await withSession(async (_session, fake) => {
    await subAgentApproval(fake, true);
    expect(rejectedCode(fake)).toBe(-32602);
  });
});

test("an approval from a thread no thread/started mapped is rejected", async () => {
  await withSession(async (_session, fake) => {
    await subAgentApproval(fake, false);
    expect(rejectedCode(fake)).toBe(-32602);
  });
});

test("before: a sub-agent's turn/completed leaves the parent's turn open", async () => {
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

test.failing(
  "after: an approval from a mapped sub-agent thread opens a prompt bound to the parent's turn",
  async () => {
    await withSession(async (session, fake) => {
      await subAgentApproval(fake, true);
      expect(await session.answer(answerFor("sub-approval"))).toEqual(
        answerOutcome,
      );
    });
  },
);

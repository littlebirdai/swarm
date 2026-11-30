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
} from "./app-server-fixture";

installAppServerFixtureHooks();

const subThread = "codex-sub-agent-thread";
const subTurn = "sub-agent-turn-1";

async function withSubAgentApproval(
  check: (
    session: ProviderOwnedSession,
    fake: ReturnType<typeof fixture>,
  ) => Promise<void>,
) {
  const fake = fixture();
  const { session } = requireOpened(await fake.client.start(fake.spec));
  try {
    const events = session.events[Symbol.asyncIterator]();
    await session.steer(steer);
    await events.next();
    await fake.wrote({ frame: approval(subThread, subTurn, "sub-approval") });
    await fake.waitObserved((items) =>
      items.some((entry) => entry.action === "rejected"),
    );
    await check(session, fake);
  } finally {
    await session.close();
  }
}

test("before: a sub-agent's approval request is rejected as not belonging to the active turn", async () => {
  await withSubAgentApproval(async (_session, fake) => {
    expect(
      fake.observed().find((entry) => entry.action === "rejected")?.message
        .error,
    ).toMatchObject({ code: -32602 });
  });
});

test.failing(
  "after: a sub-agent's approval request opens a prompt for the parent's run",
  async () => {
    await withSubAgentApproval(async (session) => {
      expect(await session.answer(answer)).toEqual(answerOutcome);
    });
  },
);

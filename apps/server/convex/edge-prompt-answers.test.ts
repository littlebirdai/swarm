import { cardPromptDigest } from "../test-helpers/approval-card-digest.testkit";
import { expect, setSystemTime, test } from "bun:test";
import type { CommandsNextResponse } from "@codecast/edge-contract";
import { asUser } from "../test-helpers/database.testkit";
import {
  edgePromptFixture,
  installEdgePromptTestClock,
} from "../test-helpers/edge-prompt.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import {
  boot,
  leaseMs,
  machine,
  start,
} from "../test-helpers/run-lease.testkit";
import { api, internal } from "./_generated/api";

installEdgePromptTestClock();

test("question answers deliver with the authenticated actor only to the run device and boot", async () => {
  const f = await edgePromptFixture();
  const answer = {
    type: "answers" as const,
    answers: { "question-id": ["Choice"] },
  };
  const id = await f.answer(answer);
  expect(
    await f.browser.query(api.permissions.getPendingPermissions, {
      conversation_id: f.conversation,
    }),
  ).toEqual([]);
  expect(await f.next(f.wrongDevice, boot, "wrong-machine")).toEqual({
    v: 1,
    status: "empty",
  });
  expect(await f.next(f.wrongDevice)).toEqual({ v: 1, status: "empty" });
  expect(await f.next(f.wrongUser)).toEqual({ v: 1, status: "empty" });
  expect(await f.next(f.bearer, "old-boot")).toEqual({ v: 1, status: "empty" });
  const expected = {
    v: 1,
    status: "command",
    command_id: id,
    name: "prompt_answer",
    claim: {
      session: f.conversation,
      run: 1,
      fencing_token: f.lease.fencing_token,
    },
    expected: { kind: "prompt", run: 1, prompt_id: f.target.prompt_id },
    args: { by: { kind: "person", id: f.owner }, answer },
  } satisfies CommandsNextResponse;
  expect(await f.next()).toEqual(expected);
  expect(await f.next()).toEqual(expected);

  const result = {
    v: 1,
    machine,
    boot,
    command_id: id,
    claim: expected.claim,
    outcome: "completed",
    output: null,
  };
  const bad = await f.post("commands.result", {
    ...result,
    claim: { ...result.claim, fencing_token: "wrong" },
  });
  expect(await bad.json()).toEqual({ v: 1, status: "stale" });
  expect(await f.next()).toEqual(expected);
  const unclaimed = await f.post("commands.result", {
    ...result,
    claim: undefined,
  });
  expect(unclaimed.status).toBe(200);
  expect(await unclaimed.json()).toEqual({ v: 1, status: "stale" });
  expect(await f.next()).toEqual(expected);
  expect(await f.rows()).toMatchObject([{ _id: id }]);
  expect((await f.rows())[0]?.finished_at).toBeUndefined();
  const ack = await f.post("commands.result", result);
  expect(await ack.json()).toEqual({ v: 1, status: "recorded" });
  const retry = await f.post("commands.result", result);
  expect(await retry.json()).toEqual({ v: 1, status: "duplicate" });
  expect(await f.next()).toEqual({ v: 1, status: "empty" });
  expect(await f.rows()).toMatchObject([
    { _id: id, actor_user_id: f.owner, answer },
  ]);
});

test("concurrent answers to the same prompt record just one decision", async () => {
  const f = await edgePromptFixture("permission");
  const results = await Promise.allSettled([
    f.answer({ type: "allow" }),
    f.answer({ type: "deny" }),
  ]);
  expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(
    1,
  );
  expect(results.filter(({ status }) => status === "rejected")).toEqual([
    expect.objectContaining({
      reason: expect.objectContaining({
        message: "ALREADY_ANSWERED",
      }),
    }),
  ]);
  expect(await f.rows()).toHaveLength(1);
  expect(await f.next()).toMatchObject({
    name: "prompt_answer",
    args: { answer: (await f.rows())[0].answer },
  });
});

test("a replacement lease cannot deliver an answer from the finished lease", async () => {
  const f = await edgePromptFixture("permission");
  await f.answer({ type: "allow" });
  setSystemTime(new Date(start + leaseMs + 1));
  const replacement = await f.claim("replacement");
  if (replacement.status !== "granted")
    throw new Error("Expected replacement lease");
  await f.append(
    [
      { ...f.base, seq: 3, kind: "turn.started", body: {} },
      {
        ...f.base,
        seq: 4,
        kind: "prompt.opened",
        body: { prompt_id: f.target.prompt_id, kind: "permission" },
      },
    ],
    replacement.fencing_token,
  );
  expect(await f.next()).toEqual({ v: 1, status: "empty" });
  const fresh = await f.createCard(
    "replacement-request",
    replacement.fencing_token,
  );
  expect(
    await f.browser.mutation(api.approvalDecisions.answer, {
      card_id: fresh,
      prompt_digest: await cardPromptDigest(f.t, fresh),
      remember: false,
      answer: { type: "allow" },
    }),
  ).toMatchObject({ status: "accepted" });
  expect(await f.next()).toMatchObject({
    claim: { fencing_token: replacement.fencing_token },
    args: { answer: { type: "allow" } },
  });
});

test("an unsigned caller and another signed-in person cannot answer the card", async () => {
  const f = await edgePromptFixture();
  const other = await f.t.run(({ db }) =>
    fixtureRows(db, "wrong prompt actor").user(),
  );
  const browser = asUser(f.t, other);
  const args = {
    card_id: f.cardId,
    answer: { type: "deny" } as const,
    remember: false,
    prompt_digest: await cardPromptDigest(f.t, f.cardId),
  };
  for (const client of [browser, f.t]) {
    expect(
      await client.mutation(api.approvalDecisions.answer, args),
    ).toMatchObject({
      status: "refused",
      code: "STALE_OR_UNAUTHORIZED_PROMPT",
    });
  }
  expect(await f.rows()).toEqual([]);
});

test("conversation deletion removes queued prompt answers and stops command delivery immediately", async () => {
  const f = await edgePromptFixture();
  await f.answer();
  await f.browser.mutation(api.sessionDelete.deleteSession, {
    conversation_id: f.conversation,
  });
  expect(await f.next()).toEqual({ v: 1, status: "empty" });
  await f.t.mutation(internal.sessionDelete.purgeConversationRows, {
    conversation_id: f.conversation,
  });
  expect(await f.rows()).toEqual([]);
});

test("account deletion removes orphan prompt answers by owner", async () => {
  const f = await edgePromptFixture();
  await f.answer();
  await f.t.run(({ db }) => db.delete(f.conversation));
  await f.t.mutation(internal.accountDelete.purgeAccount, { user_id: f.owner });
  expect(await f.rows()).toEqual([]);
  expect(await f.t.run(({ db }) => db.get(f.owner))).toBeNull();
});

test("settlement, turn end, and lease release remove durable prompt details", async () => {
  const f = await edgePromptFixture("permission");
  const openTurn = async () =>
    (await f.t.run(({ db }) => db.query("run_turn_projections").unique()))
      ?.open_turn;
  const details = async () => (await openTurn())?.prompt_details ?? [];
  await f.append([
    {
      ...f.base,
      seq: 3,
      kind: "prompt.opened",
      body: { prompt_id: "next", kind: "permission" },
    },
  ]);
  expect((await details()).map(({ prompt_id }) => prompt_id)).toEqual([
    f.target.prompt_id,
    "next",
  ]);
  await f.append([
    {
      ...f.base,
      seq: 4,
      kind: "prompt.settled",
      body: {
        prompt_id: f.target.prompt_id,
        by: { kind: "person", id: f.owner },
        answer: { type: "deny" },
      },
    },
  ]);
  expect((await details()).map(({ prompt_id }) => prompt_id)).toEqual(["next"]);
  expect((await openTurn())?.prompt_details).toEqual([
    { prompt_id: "next", kind: "permission" },
  ]);

  await f.append([
    { ...f.base, seq: 5, kind: "turn.ended", body: { reason: "done" } },
  ]);
  expect(await details()).toEqual([]);
  expect(await openTurn()).toBeNull();

  const newTurn = { ...f.base, turn: "another-turn" };
  await f.append([
    { ...newTurn, seq: 6, kind: "turn.started", body: {} },
    {
      ...newTurn,
      seq: 7,
      kind: "prompt.opened",
      body: { prompt_id: "next", kind: "question" },
    },
    {
      ...newTurn,
      seq: 8,
      kind: "context",
      body: {
        data: {
          prompt_id: "next",
          questions: [{ id: "once", is_secret: true }],
        },
      },
    },
  ]);
  expect(await details()).toHaveLength(1);
  expect(
    await f.t.mutation(
      internal.edgeRunLease.release,
      f.requestFence(f.lease.fencing_token),
    ),
  ).toMatchObject({ status: "released" });
  expect(await details()).toEqual([]);
  expect(await openTurn()).toBeNull();

  const replacement = await f.claim("replacement");
  if (replacement.status !== "granted")
    throw new Error("Expected replacement lease");
  await f.append(
    [
      { ...newTurn, seq: 9, kind: "turn.started", body: {} },
      {
        ...newTurn,
        seq: 10,
        kind: "prompt.opened",
        body: { prompt_id: "next", kind: "question" },
      },
    ],
    replacement.fencing_token,
  );
  expect(await details()).toEqual([{ prompt_id: "next", kind: "question" }]);
});

test("the source cannot pull a queued prompt answer during a forced move", async () => {
  const f = await edgePromptFixture();
  const target = "prompt-move-destination";
  await f.t.run(({ db }) =>
    fixtureRows(db, "prompt move destination").device(f.owner, {
      device_id: target,
    }),
  );
  const id = await f.answer({
    type: "answers",
    answers: { "question-id": ["Choice"] },
  });
  expect(await f.next()).toMatchObject({ status: "command", command_id: id });
  await f.browser.mutation(api.edgeRunLease.forceMove, {
    conversation_id: f.conversation,
    expected_source_epoch: 1,
    destination_device_id: target,
    acknowledge_source_may_still_run: true,
  });
  expect(await f.next()).toEqual({ v: 1, status: "empty" });
});

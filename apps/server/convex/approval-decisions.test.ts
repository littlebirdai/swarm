import { expect, setSystemTime, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { asUser } from "../test-helpers/database.testkit";
import { installEdgePromptTestClock } from "../test-helpers/edge-prompt.testkit";
import { startApprovalRun } from "./lib/approval-run.state";
import {
  leaseMs,
  setupRunLease,
  start,
} from "../test-helpers/run-lease.testkit";

installEdgePromptTestClock();

async function launched() {
  const f = await setupRunLease();
  const lease = await f.claim("approval");
  if (lease.status !== "granted") throw new Error("Expected a run lease");
  const browser = asUser(f.t, f.owner);
  const request = {
    api_token: f.bearer,
    conversation_id: f.conversation,
    run_id: "fenced:1",
    fencing_token: lease.fencing_token,
    stage: "provider_asked" as const,
    kind: "permission" as const,
    aspects: [
      {
        class: "plain" as const,
        permission: "bash",
        patterns: ["git status"],
        always: ["git status"],
      },
    ],
    tool_name: "Bash",
    arguments_preview: "git status",
    fenced_prompt_id: "approval-item",
    fenced_prompt_turn_id: "turn",
    request_key: "request",
  };
  const decide = (patch: Partial<typeof request> = {}) =>
    f.t.mutation(api.approvalDecisions.decide, { ...request, ...patch });
  const cards = () =>
    f.t.run(({ db }) => db.query("pending_permissions").collect());
  const append = (events: object[]) =>
    f.t.mutation(internal.edgeRunLease.append, {
      ...f.requestFence(lease.fencing_token),
      events_json: JSON.stringify(events),
    });
  return { ...f, browser, request, decide, cards, append };
}

test("G3 refuses every token without the session's device binding", async () => {
  const f = await launched();
  for (const api_token of [f.wrongDevice, f.wrongUser, f.unbound]) {
    expect(await f.decide({ api_token })).toMatchObject({
      outcome: "deny",
      reason: "context",
    });
  }
  expect(await f.cards()).toEqual([]);
});

test("G5 joins a request to its existing card", async () => {
  const f = await launched();
  const first = await f.decide();
  const repeated = await f.decide();
  expect(first).toMatchObject({ outcome: "ask", card_id: expect.any(String) });
  expect(repeated).toMatchObject({
    outcome: "ask",
    reason: "duplicate",
    card_id: first.card_id,
  });
  expect(await f.cards()).toHaveLength(1);
});

test("A8 applies the live policy at answer time", async () => {
  const f = await launched();
  await f.decide();
  const [card] = await f.cards();
  await f.t.run(async ({ db }) => {
    await db.patch(f.owner, {
      approval_policy: { actions: { bash: "never" } },
    });
  });
  const answer = await f.browser.mutation(api.approvalDecisions.answer, {
    card_id: card!._id,
    answer: { type: "allow" },
    remember: true,
  });
  expect(answer).toMatchObject({
    status: "refused",
    code: "DECLINED_BY_POLICY",
  });
  expect(await f.cards()).toMatchObject([{ status: "declined_by_policy" }]);
  expect(
    await f.t.run(({ db }) => db.query("edge_prompt_answers").collect()),
  ).toMatchObject([
    { actor_user_id: "system:policy_changed", answer: { type: "deny" } },
  ]);
});

test("A20 refuses approval and ends the card after a lease lapse", async () => {
  const f = await launched();
  await f.decide();
  const [card] = await f.cards();
  setSystemTime(new Date(start + leaseMs + 1));
  const answer = await f.browser.mutation(api.approvalDecisions.answer, {
    card_id: card!._id,
    answer: { type: "allow" },
    remember: true,
  });
  expect(answer).toMatchObject({
    status: "refused",
    code: "STALE_OR_UNAUTHORIZED_PROMPT",
  });
  expect(await f.cards()).toMatchObject([
    { status: "session_ended", answer: { type: "cancel" } },
  ]);
  expect(
    await f.t.run(({ db }) => db.query("edge_prompt_answers").collect()),
  ).toEqual([]);
});

test("V13 ends only the cards and answers of the turn that ended", async () => {
  const f = await launched();
  const base = {
    v: 1,
    session: f.conversation,
    run: 1,
    source: "provider",
    at: start,
    turn: "turn",
  };
  await f.append([{ ...base, seq: 1, kind: "turn.started", body: {} }]);
  await f.decide();
  await f.decide({
    request_key: "answered",
    fenced_prompt_id: "answered-item",
  });
  await f.decide({
    request_key: "another-turn",
    fenced_prompt_id: "another-item",
    fenced_prompt_turn_id: "next",
  });
  const answered = (await f.cards()).find(
    (card) => card.request_key === "answered",
  )!;
  await f.browser.mutation(api.approvalDecisions.answer, {
    card_id: answered._id,
    answer: { type: "allow" },
    remember: false,
  });
  expect(
    await f.append([
      { ...base, seq: 2, kind: "turn.ended", body: { reason: "completed" } },
    ]),
  ).toMatchObject({ status: "appended" });
  const state = Object.fromEntries(
    (await f.cards()).map((card) => [card.request_key, card.status]),
  );
  expect(state).toEqual({
    request: "cancelled",
    answered: "approved",
    "another-turn": "pending",
  });
  expect(
    await f.t.run(({ db }) => db.query("edge_prompt_answers").collect()),
  ).toMatchObject([{ finished_at: start }]);
  expect(
    await f.t.run(({ db }) => db.query("approval_runs").collect()),
  ).toMatchObject([{ status: "live" }]);
});

test("A19 refuses an answer on a stopped session", async () => {
  const f = await launched();
  await f.decide();
  const [card] = await f.cards();
  await f.t.run(({ db }) =>
    db.patch(f.conversation, { inbox_killed_at: start }),
  );
  expect(
    await f.browser.mutation(api.approvalDecisions.answer, {
      card_id: card!._id,
      answer: { type: "allow" },
      remember: false,
    }),
  ).toMatchObject({ status: "refused", code: "STALE_OR_UNAUTHORIZED_PROMPT" });
});

test("SC7 settles the fenced card after its lease expired even when the machine still beats", async () => {
  const f = await launched();
  await f.decide();
  setSystemTime(new Date(start + leaseMs + 1));
  await f.t.mutation(internal.approvalDecisions.sweepCards, {
    cursor: null,
    fenced: true,
  });
  expect(await f.cards()).toMatchObject([{ status: "session_ended" }]);
});

test("V10 keeps the policy reason when the kill path ends the same run", async () => {
  const f = await launched();
  await f.decide();
  await f.t.run(async (ctx) => {
    const binding = await ctx.db
      .query("execution_bindings")
      .withIndex("by_conversation_epoch", (q) =>
        q.eq("conversation_id", f.conversation).eq("epoch", 1),
      )
      .unique();
    if (!binding) throw new Error("Missing active binding");
    await startApprovalRun(ctx, { ...binding, launch: { rule: "l4" } });
    await ctx.db.patch(f.owner, {
      approval_policy: { actions: { bash: "always_ask" } },
    });
  });
  await f.t.mutation(internal.approvalDecisions.recheckOpen, {
    target: { scope: "conversation", id: f.conversation },
    phase: "runs",
    cursor: null,
  });
  expect(
    await f.t.run(({ db }) => db.query("approval_runs").collect()),
  ).toMatchObject([
    {
      status: "ended",
      ended_reason:
        "The approval policy changed, and this agent cannot follow it.",
    },
  ]);
  expect(await f.cards()).toMatchObject([
    {
      status: "session_ended",
      settled_by: { kind: "system", reason: "session_ended" },
    },
  ]);
});

test("A12 and A14 keep the approved rule and settle only siblings it allows", async () => {
  const f = await launched();
  await f.t.run(({ db }) => db.patch(f.conversation, { git_root: "/fixture" }));
  const primary = await f.decide();
  const covered = await f.decide({
    request_key: "covered",
    fenced_prompt_id: "covered",
  });
  const other = await f.decide({
    request_key: "different",
    fenced_prompt_id: "different",
    aspects: [
      {
        class: "plain",
        permission: "bash",
        patterns: ["git diff"],
        always: ["git diff"],
      },
    ],
  });
  expect(
    await f.browser.query(api.permissions.getPendingPermissions, {
      conversation_id: f.conversation,
    }),
  ).toContainEqual(
    expect.objectContaining({
      _id: primary.card_id,
      remember_allow: [{ permission: "bash", pattern: "git status" }],
    }),
  );
  expect(
    await f.browser.mutation(api.approvalDecisions.answer, {
      card_id: primary.card_id!,
      answer: { type: "allow" },
      remember: true,
    }),
  ).toMatchObject({ status: "accepted" });
  const cards = await f.cards();
  expect(cards.find(({ _id }) => _id === covered.card_id)?.status).toBe(
    "approved",
  );
  expect(cards.find(({ _id }) => _id === other.card_id)?.status).toBe(
    "pending",
  );
  const state = await f.t.run(async ({ db }) => ({
    user: await db.get(f.owner),
    rules: await db.query("permission_rules").collect(),
  }));
  expect(state.rules).toMatchObject([
    {
      user_id: f.owner,
      permission: "bash",
      pattern: "git status",
      action: "allow",
    },
  ]);
  expect(state.user?.approval_policy_version).toBe(1);
});

test.each([
  ["A1", { type: "allow" }, "approved"],
  ["A9", { type: "deny", message: "Use a different command." }, "denied"],
] as const)(
  "%s applies the owner's answer once",
  async (_id, answer, status) => {
    const f = await launched();
    await f.decide();
    const [card] = await f.cards();
    const result = await f.browser.mutation(api.approvalDecisions.answer, {
      card_id: card!._id,
      answer,
      remember: false,
    });
    expect(result).toMatchObject({ status: "accepted" });
    expect(await f.cards()).toMatchObject([
      { status, answer, settled_by: { kind: "person", id: f.owner } },
    ]);
    expect(
      await f.t.run(({ db }) => db.query("permission_rules").collect()),
    ).toEqual([]);
  },
);

test("A6 refuses an anonymous answer without changing the card", async () => {
  const f = await launched();
  await f.decide();
  const [card] = await f.cards();
  const result = await f.t.mutation(api.approvalDecisions.answer, {
    card_id: card!._id,
    answer: { type: "allow" },
    remember: false,
  });
  expect(result).toMatchObject({
    status: "refused",
    code: "STALE_OR_UNAUTHORIZED_PROMPT",
  });
  expect(await f.cards()).toEqual([card]);
});

test("A7 refuses a second answer and reports the first", async () => {
  const f = await launched();
  await f.decide();
  const [card] = await f.cards();
  const submit = (answer: { type: "allow" | "deny" }) =>
    f.browser.mutation(api.approvalDecisions.answer, {
      card_id: card!._id,
      answer,
      remember: false,
    });
  expect(await submit({ type: "deny" })).toMatchObject({ status: "accepted" });
  const settled = await f.cards();
  expect(await submit({ type: "allow" })).toMatchObject({
    status: "refused",
    code: "ALREADY_ANSWERED",
    answer: { type: "deny" },
  });
  expect(await f.cards()).toEqual(settled);
});

test("G4 refuses a request for an unknown run even with a valid lease token", async () => {
  const f = await launched();
  expect(await f.decide({ run_id: "fenced:999" })).toMatchObject({
    outcome: "deny",
    reason: "context",
  });
  expect(await f.cards()).toEqual([]);
});

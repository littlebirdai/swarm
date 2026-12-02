import { cardPromptDigest } from "../test-helpers/approval-card-digest.testkit";
import {
  approvalCardId,
  setupPolicyFixture,
} from "../test-helpers/approval-policy.testkit";
import { shellRequest } from "@codecast/policy/permissionRules";
import {
  STEER_BATON_CAPABILITY,
  TAKEOVER_FENCE_CAPABILITY,
} from "@codecast/edge-contract";
import { expect, setSystemTime, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { asUser } from "../test-helpers/database.testkit";
import { insertDevice } from "../test-helpers/device.testkit";
import { installEdgePromptTestClock } from "../test-helpers/edge-prompt.testkit";
import type { FunctionArgs } from "convex/server";
import type { Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { endApprovalRun, startApprovalRun } from "./lib/approval-run.state";
import {
  leaseMs,
  machine,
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
  const decide = (
    patch: Partial<FunctionArgs<typeof api.approvalDecisions.decide>> = {},
  ) => f.t.mutation(api.approvalDecisions.decide, { ...request, ...patch });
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
    card_id: approvalCardId(first),
  });
  expect(await f.cards()).toHaveLength(1);
});

test("A8 applies the live policy at answer time", async () => {
  const f = await launched();
  await f.decide();
  const [card] = await f.cards();
  const suggestion = await f.t.run(async ({ db }) => {
    await db.patch(f.owner, {
      approval_policy: { actions: { bash: "never" } },
    });
    return db.insert("guest_suggestions", {
      conversation_id: f.conversation,
      owner_user_id: f.owner,
      author_user_id: f.owner,
      guest_name: "Proposer",
      kind: "permission",
      permission_id: card!._id,
      decision: "denied",
      body: "Deny Bash",
      status: "pending",
      created_at: Date.now(),
    });
  });
  const answer = await f.browser.mutation(api.approvalDecisions.answer, {
    card_id: card!._id,
    prompt_digest: await cardPromptDigest(f.t, card!._id),
    answer: { type: "allow" },
    remember: true,
  });
  expect(answer).toMatchObject({
    status: "refused",
    code: "DECLINED_BY_POLICY",
  });
  expect(await f.cards()).toMatchObject([{ status: "declined_by_policy" }]);
  expect(await f.t.run(({ db }) => db.get(suggestion))).toMatchObject({
    status: "sent",
  });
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
    prompt_digest: await cardPromptDigest(f.t, card!._id),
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
    prompt_digest: await cardPromptDigest(f.t, answered._id),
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
      prompt_digest: await cardPromptDigest(f.t, card!._id),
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
  const primaryId = approvalCardId(primary);
  const coveredId = approvalCardId(covered);
  const otherId = approvalCardId(other);
  expect(
    await f.browser.query(api.permissions.getPendingPermissions, {
      conversation_id: f.conversation,
    }),
  ).toContainEqual(
    expect.objectContaining({
      _id: primaryId,
      remember_allow: [{ permission: "bash", pattern: "git status" }],
    }),
  );
  expect(
    await f.browser.mutation(api.approvalDecisions.answer, {
      card_id: primaryId,
      prompt_digest: await cardPromptDigest(f.t, primaryId),
      answer: { type: "allow" },
      remember: true,
    }),
  ).toMatchObject({ status: "accepted" });
  const cards = await f.cards();
  expect(cards.find(({ _id }) => _id === coveredId)?.status).toBe("approved");
  expect(cards.find(({ _id }) => _id === otherId)?.status).toBe("pending");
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
      prompt_digest: await cardPromptDigest(f.t, card!._id),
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
    prompt_digest: await cardPromptDigest(f.t, card!._id),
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
  const submit = async (answer: { type: "allow" | "deny" }) =>
    f.browser.mutation(api.approvalDecisions.answer, {
      card_id: card!._id,
      prompt_digest: await cardPromptDigest(f.t, card!._id),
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

test("an invalid fenced prompt is audited as a denial", async () => {
  const f = await launched();
  expect(await f.decide({ fenced_prompt_id: "" })).toMatchObject({
    outcome: "deny",
    reason: "unclassified",
  });
  expect(await f.cards()).toEqual([]);
  expect(
    await f.t.run(({ db }) => db.query("approval_decisions").collect()),
  ).toMatchObject([{ outcome: "deny", reason: "unclassified" }]);
});

test("SC7 settles a pending fenced card even if its run was already ended", async () => {
  const f = await launched();
  await f.decide();
  await f.t.run(async (ctx) => {
    await endApprovalRun(ctx, f.conversation, "original_stop");
    const [card] = await ctx.db.query("pending_permissions").collect();
    await ctx.db.patch(card!._id, { status: "pending" });
  });
  await f.t.mutation(internal.approvalDecisions.sweepCards, {
    fenced: true,
    cursor: null,
  });
  expect(await f.cards()).toMatchObject([
    {
      status: "session_ended",
      settled_by: { kind: "system", reason: "session_ended" },
    },
  ]);
  expect(
    await f.t.run(({ db }) => db.query("approval_runs").collect()),
  ).toMatchObject([{ status: "ended", ended_reason: "original_stop" }]);
});

test("G8 rechecks the open cards and declines requests the policy now denies", async () => {
  const f = await launched();
  await f.decide();
  await f.t.run(({ db }) =>
    db.patch(f.owner, { approval_policy: { actions: { bash: "never" } } }),
  );
  await f.t.mutation(internal.approvalDecisions.recheckOpen, {
    target: { scope: "conversation", id: f.conversation },
    phase: "cards",
    cursor: null,
  });
  expect(await f.cards()).toMatchObject([
    {
      status: "declined_by_policy",
      settled_by: { kind: "system", reason: "policy_changed" },
    },
  ]);
});

test("A13 remembers a rejection with raw patterns when always is empty", async () => {
  const f = await launched();
  await f.t.run(({ db }) => db.patch(f.conversation, { git_root: "/fixture" }));
  const card = await f.decide({
    aspects: [{ ...f.request.aspects[0]!, always: [] }],
  });
  expect(
    await f.browser.mutation(api.approvalDecisions.answer, {
      card_id: approvalCardId(card),
      prompt_digest: await cardPromptDigest(f.t, approvalCardId(card)),
      answer: { type: "deny" },
      remember: true,
    }),
  ).toMatchObject({ status: "accepted" });
  expect(
    await f.t.run(({ db }) => db.query("permission_rules").collect()),
  ).toMatchObject([
    { action: "deny", permission: "bash", pattern: "git status" },
  ]);
  expect(
    (await f.t.run(({ db }) => db.get(f.owner)))?.approval_policy_version,
  ).toBe(1);
});

async function shareWith(
  db: MutationCtx["db"],
  conversation: Id<"conversations">,
  owner: Id<"users">,
  ...teammates: Id<"users">[]
) {
  const team = await db.insert("teams", {
    name: "Approval team",
    invite_code: "approval-fixture-team",
    created_at: start,
  });
  for (const user_id of [owner, ...teammates])
    await db.insert("team_memberships", {
      user_id,
      team_id: team,
      role: "member",
      joined_at: start,
    });
  await db.patch(conversation, {
    team_id: team,
    is_private: false,
    team_visibility: "full",
  });
}

function matchingMachine(db: MutationCtx["db"], viewer: Id<"users">) {
  return insertDevice(db, {
    user_id: viewer,
    device_id: machine,
    label: "Machine",
    platform: "macos",
    last_seen: start,
  });
}

test.each(["co-owner", "machine owner"] as const)(
  "A3/A4 tell the %s to ask the session owner",
  async (role) => {
    const f = await launched();
    const decision = await f.decide();
    const viewer = await f.t.run(async ({ db }) => {
      const id = await db.insert("users", { name: role });
      if (role === "co-owner") {
        await db.insert("session_owners", {
          conversation_id: f.conversation,
          user_id: id,
          added_at: Date.now(),
          added_by: f.owner,
        });
      } else {
        await shareWith(db, f.conversation, f.owner, id);
        await matchingMachine(db, id);
      }
      return id;
    });
    expect(
      await asUser(f.t, viewer).mutation(api.approvalDecisions.answer, {
        card_id: approvalCardId(decision),
        prompt_digest: await cardPromptDigest(f.t, approvalCardId(decision)),
        answer: { type: "allow" },
        remember: false,
      }),
    ).toMatchObject({
      status: "refused",
      message: "Only the session owner can answer this.",
    });
    expect(await f.cards()).toMatchObject([{ status: "pending" }]);
  },
);

test("A4 a matching device ID grants no access to a private approval card", async () => {
  const f = await launched();
  const card = await f.decide();
  const stranger = await f.t.run(async ({ db }) => {
    const id = await db.insert("users", { name: "Unrelated viewer" });
    await matchingMachine(db, id);
    return id;
  });
  expect(
    await asUser(f.t, stranger).mutation(api.approvalDecisions.answer, {
      card_id: approvalCardId(card),
      prompt_digest: await cardPromptDigest(f.t, approvalCardId(card)),
      answer: { type: "allow" },
      remember: false,
    }),
  ).toMatchObject({ status: "refused", code: "STALE_OR_UNAUTHORIZED_PROMPT" });
  expect(await f.cards()).toMatchObject([{ status: "pending" }]);
});

test("A1 the owner can answer a fenced routine question after retaking the baton", async () => {
  const f = await launched();
  const { teammate, coOwner, machineOwner } = await f.t.run(async ({ db }) => {
    const binding = (await db.get(f.binding))!;
    await db.patch(binding._id, {
      capabilities: [
        ...(binding.capabilities ?? []),
        STEER_BATON_CAPABILITY,
        TAKEOVER_FENCE_CAPABILITY,
      ],
    });
    const teammate = await db.insert("users", { name: "Drive teammate" });
    const coOwner = await db.insert("users", { name: "Co-owner" });
    const machineOwner = await db.insert("users", { name: "Machine owner" });
    await shareWith(db, f.conversation, f.owner, teammate, machineOwner);
    await matchingMachine(db, machineOwner);
    await db.insert("session_owners", {
      conversation_id: f.conversation,
      user_id: coOwner,
      added_by: f.owner,
      added_at: start,
    });
    await db.insert("claims", {
      conversation_id: f.conversation,
      kind: "steer",
      holder: teammate,
      token: 1,
      lease_until: start + leaseMs,
    });
    return { teammate, coOwner, machineOwner };
  });
  await f.append([
    {
      v: 1,
      session: f.conversation,
      run: 1,
      seq: 1,
      source: "provider",
      at: start,
      turn: "turn",
      kind: "turn.started",
      body: {},
    },
  ]);
  const card = await f.decide({
    kind: "question_routine",
    tool_name: "AskUserQuestion",
    aspects: [
      { class: "question", permission: "question", patterns: [], always: [] },
    ],
    question: {
      type: "input",
      summary: "Choose a color",
      questions: [
        {
          id: "color",
          label: "Color",
          options: [{ id: "blue", label: "Blue" }],
        },
      ],
    },
  });
  expect(card.outcome).toBe("ask");
  const answer = async (viewer: Id<"users">) =>
    asUser(f.t, viewer).mutation(api.approvalDecisions.answer, {
      card_id: approvalCardId(card),
      prompt_digest: await cardPromptDigest(f.t, approvalCardId(card)),
      answer: { type: "option", option_id: "blue" },
      remember: false,
    });
  for (const viewer of [f.owner, coOwner, machineOwner]) {
    expect(await answer(viewer)).toMatchObject({
      status: "refused",
      code: "STALE_OR_UNAUTHORIZED_PROMPT",
    });
  }
  expect(
    await f.browser.mutation(api.collab.takeOverSteer, {
      conversation_id: f.conversation,
      expected: { id: "turn", run: 1, start_event_seq: 1 },
      expected_holder: teammate,
      expected_token: 1,
    }),
  ).toMatchObject({ status: "granted" });
  expect(await answer(f.owner)).toMatchObject({ status: "accepted" });
});

test("T5 prunes settled cards after 24 hours and keeps pending cards", async () => {
  const f = await launched();
  const settled = await f.decide();
  const pending = await f.decide({
    request_key: "other-request",
    fenced_prompt_id: "other-item",
  });
  await f.browser.mutation(api.approvalDecisions.answer, {
    card_id: approvalCardId(settled),
    prompt_digest: await cardPromptDigest(f.t, approvalCardId(settled)),
    answer: { type: "allow" },
    remember: false,
  });
  const prune = () => f.t.mutation(internal.approvalDecisions.prune, {});
  setSystemTime(new Date(start + 86_400_000));
  await prune();
  expect(await f.cards()).toHaveLength(2);
  setSystemTime(new Date(start + 86_400_001));
  await prune();
  expect(await f.cards()).toMatchObject([
    { _id: approvalCardId(pending), status: "pending" },
  ]);
});

test.each(["bypassPermissions", "acceptEdits", "dontAsk", "auto"] as const)(
  "M1 the server refuses permission mode %s",
  async (target) => {
    const f = await launched();
    await expect(
      f.browser.mutation(api.sessionRestart.setPermissionMode, {
        conversation_id: f.conversation,
        target: target as never,
      }),
    ).rejects.toThrow();
  },
);

test.each(["plan", "default"] as const)(
  "M2 the owner can request %s mode",
  async (target) => {
    const f = await launched();
    await f.browser.mutation(api.sessionRestart.setPermissionMode, {
      conversation_id: f.conversation,
      target,
    });
    const rows = await f.t.run(({ db }) =>
      db.query("daemon_commands").collect(),
    );
    expect(
      rows.some(
        (row) =>
          row.command === "set_permission_mode" &&
          row.args !== undefined &&
          JSON.parse(row.args).target === target,
      ),
    ).toBe(true);
  },
);

test("M3 and M4 refuse raw Shift+Tab and keys on an open approval", async () => {
  const f = await launched();
  const send = (keys: string) =>
    f.browser.mutation(api.sessionRestart.sendKeysToSession, {
      conversation_id: f.conversation,
      keys,
    });
  await expect(send("BTab")).rejects.toThrow("Raw keys are unavailable");
  await f.decide();
  await expect(send("Enter")).rejects.toThrow("Raw keys are unavailable");
  expect(
    (await f.t.run(({ db }) => db.query("daemon_commands").collect())).some(
      (row) => row.command === "send_keys",
    ),
  ).toBe(false);
});

test("V13 enqueuing a restart ends the previous run and its cards immediately", async () => {
  const f = await launched();
  await f.t.run(async ({ db }) => {
    const binding = await db.get(f.binding);
    await db.patch(f.binding, {
      required_capabilities: [
        ...binding!.required_capabilities,
        STEER_BATON_CAPABILITY,
      ],
    });
  });
  await f.decide();
  await f.browser.mutation(api.sessionRestart.restartSession, {
    conversation_id: f.conversation,
  });
  const state = await f.t.run(async ({ db }) => ({
    cards: await db.query("pending_permissions").collect(),
    runs: await db.query("approval_runs").collect(),
    commands: await db.query("daemon_commands").collect(),
  }));
  expect(state.cards).toMatchObject([{ status: "session_ended" }]);
  expect(
    state.runs.find((row) => row.conversation_id === f.conversation),
  ).toMatchObject({
    status: "ended",
    ended_reason: "restart",
  });
  expect(state.commands).toEqual([]);
});

test("approval registration cannot launch a child on a different machine", async () => {
  const f = await setupRunLease();
  const parent = await f.t.run(async ({ db }) => {
    const row = (await db.get(f.conversation))!;
    expect(row.owner_device_id).toBe(machine);
    return row;
  });
  const result = await f.t.mutation(api.approvalDecisions.registerRun, {
    api_token: f.wrongDevice,
    agent: "claude",
    cwd: "/fixture",
    session_id: "wrong-machine-child",
    unattended: false,
    channel: "none",
    launch: { rule: "l4" },
    parent_conversation_id: parent._id,
    fork: false,
  });
  expect(result).toMatchObject({
    status: "refused",
    message: expect.stringContaining("SESSION_NESTING_NO_DEVICE"),
  });
  expect(
    await f.t.run(({ db }) =>
      db
        .query("conversations")
        .withIndex("by_session_id", (q) =>
          q.eq("session_id", "wrong-machine-child"),
        )
        .first(),
    ),
  ).toBeNull();
});

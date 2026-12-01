import { cardPromptDigest } from "../test-helpers/approval-card-digest.testkit";
import { approvalCardId } from "../test-helpers/approval-policy.testkit";
import { expect, setSystemTime, test } from "bun:test";
import {
  STEER_BATON_CAPABILITY,
  type CanonicalEvent,
} from "@codecast/edge-contract";
import { asUser } from "../test-helpers/database.testkit";
import { installEdgePromptTestClock } from "../test-helpers/edge-prompt.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import {
  boot,
  machine,
  setupRunLease,
  start,
} from "../test-helpers/run-lease.testkit";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
installEdgePromptTestClock();

const routine = { type: "answers" as const, answers: { choice: ["Short"] } };
const allow = { type: "allow" } as const;

async function setup(sharedOnly = false) {
  const f = await setupRunLease();
  const { holder, viewer, stranger } = await f.t.run(async ({ db }) => {
    const rows = fixtureRows(db, "prompt baton roles");
    const holder = await rows.user({ name: "Driver" });
    const viewer = await rows.user();
    const stranger = await rows.user();
    const team = await rows.team();
    await db.patch(f.conversation, {
      team_id: team,
      is_private: false,
      team_visibility: "full",
      share_token: "readable-prompt",
      share_token_at: start,
    });
    await rows.membership(f.owner, team);
    if (!sharedOnly) {
      await rows.membership(holder, team);
      await rows.membership(viewer, team);
    }
    const binding = (await db.get(f.binding))!;
    await db.patch(f.binding, {
      capabilities: [...binding.capabilities!, STEER_BATON_CAPABILITY],
    });
    for (const user_id of [holder, viewer])
      await db.insert("share_redemptions", {
        conversation_id: f.conversation,
        user_id,
        token: "readable-prompt",
        used_at: start,
      });
    await db.insert("session_participants", {
      conversation_id: f.conversation,
      user_id: holder,
      rung: "drive",
      granted_by: f.owner,
      revision: 1,
      updated_at: start,
    });
    await db.insert("claims", {
      conversation_id: f.conversation,
      kind: "steer",
      holder,
      token: 1,
      lease_until: start + 5_000,
    });
    return { holder, viewer, stranger };
  });
  const lease = await f.claim("prompt-baton-run");
  if (lease.status !== "granted") throw new Error("Expected run lease");
  const base = {
    v: 1,
    session: f.conversation,
    run: 1,
    source: "provider",
    turn: "turn",
    at: start,
  } as const;
  const append = async (events: CanonicalEvent[]) => {
    expect(
      await f.t.mutation(internal.edgeRunLease.append, {
        ...f.requestFence(lease.fencing_token),
        events_json: JSON.stringify(events),
      }),
    ).toMatchObject({ status: "appended" });
  };
  await append([
    { ...base, seq: 1, kind: "turn.started", body: {} },
    {
      ...base,
      seq: 2,
      kind: "prompt.opened",
      body: {
        prompt_id: "routine",
        kind: "question",
        summary: "Choose the output",
      },
    },
    {
      ...base,
      seq: 3,
      kind: "prompt.opened",
      body: { prompt_id: "escalation", kind: "permission" },
    },
  ]);
  const card = async (routine: boolean) => {
    const kind = routine ? "question_routine" : "permission";
    const result = await f.t.mutation(api.approvalDecisions.decide, {
      api_token: f.bearer,
      conversation_id: f.conversation,
      run_id: "fenced:1",
      fencing_token: lease.fencing_token,
      request_key: kind,
      stage: "provider_asked",
      kind,
      aspects: [
        {
          class: routine ? "question" : "plain",
          permission: routine ? "question" : "bash",
          patterns: routine ? [] : ["git status"],
          always: routine ? [] : ["git status"],
        },
      ],
      tool_name: routine ? "AskUserQuestion" : "Bash",
      arguments_preview: routine
        ? "Choose the output"
        : "Private operation details",
      question: routine
        ? {
            type: "input",
            summary: "Choose the output",
            questions: [
              {
                id: "choice",
                label: "Output",
                options: [{ id: "short", label: "Short" }],
              },
            ],
          }
        : undefined,
      fenced_prompt_id: routine ? "routine" : "escalation",
      fenced_prompt_turn_id: base.turn,
    });
    return approvalCardId(result);
  };
  const question = await card(true);
  const permission = await card(false);
  const seat = (id: typeof f.owner) => {
    const browser = asUser(f.t, id);
    const feed = () =>
      browser.query(api.permissions.getPendingPermissions, {
        conversation_id: f.conversation,
      });
    return {
      feed,
      answer: async (
        card_id: Id<"pending_permissions">,
        answer: typeof routine | typeof allow,
      ) =>
        browser.mutation(api.approvalDecisions.answer, {
          card_id,
          prompt_digest: await cardPromptDigest(f.t, card_id),
          answer,
          remember: false,
        }),
    };
  };
  return {
    ...f,
    holder,
    viewer,
    stranger,
    question,
    permission,
    seat,
    ownerSeat: seat(f.owner),
    holderSeat: seat(holder),
    viewerSeat: seat(viewer),
    rows: () => f.t.run(({ db }) => db.query("edge_prompt_answers").collect()),
    next: () =>
      f.t.mutation(internal.permissions.nextEdgePromptAnswer, {
        bearer: f.bearer,
        machine,
        boot,
      }),
  };
}

test("a viewer with only a share link cannot read the fenced prompt feed", async () => {
  const f = await setup(true);
  expect(await f.viewerSeat.feed()).toEqual([]);
  expect(await f.ownerSeat.feed()).toContainEqual(
    expect.objectContaining({ _id: f.question }),
  );
});

test("a routine card names the driver and only the driver can answer", async () => {
  const f = await setup();
  for (const [seat, allowed] of [
    [f.ownerSeat, false],
    [f.holderSeat, true],
    [f.viewerSeat, false],
  ] as const) {
    expect(await seat.feed()).toContainEqual(
      expect.objectContaining({
        _id: f.question,
        answerer: { name: "Driver", can_answer: allowed },
      }),
    );
  }
  expect(await f.seat(f.stranger).feed()).toEqual([]);
  for (const seat of [f.ownerSeat, f.viewerSeat])
    expect(await seat.answer(f.question, routine)).toMatchObject({
      status: "refused",
      code: "STALE_OR_UNAUTHORIZED_PROMPT",
    });
  expect(await f.holderSeat.answer(f.question, allow)).toMatchObject({
    status: "refused",
    code: "INVALID_PROMPT_ANSWER",
  });
  expect(await f.holderSeat.answer(f.question, routine)).toMatchObject({
    status: "accepted",
  });
  expect(await f.next()).toMatchObject({
    name: "prompt_answer",
    args: { by: { kind: "person", id: f.holder }, answer: routine },
  });
});

test("a collaborator can see an escalation without its private details or authority to answer", async () => {
  const f = await setup();
  expect(await f.viewerSeat.feed()).toContainEqual(
    expect.objectContaining({
      _id: f.permission,
      arguments_preview: "",
      answerer: { can_answer: false, name: "Session owner" },
    }),
  );
  expect(await f.holderSeat.answer(f.permission, allow)).toMatchObject({
    status: "refused",
  });
  expect(await f.ownerSeat.answer(f.permission, allow)).toMatchObject({
    status: "accepted",
  });
  expect(await f.rows()).toMatchObject([
    { actor_user_id: f.owner, answer: allow },
  ]);
});

test("an expired baton passes answer authority back to the owner", async () => {
  const f = await setup();
  setSystemTime(new Date(start + 5_001));
  expect(await f.holderSeat.answer(f.question, routine)).toMatchObject({
    status: "refused",
  });
  expect(await f.ownerSeat.answer(f.question, routine)).toMatchObject({
    status: "accepted",
  });
  expect(await f.ownerSeat.answer(f.question, routine)).toMatchObject({
    status: "refused",
    code: "ALREADY_ANSWERED",
    answer: routine,
  });
  expect(await f.rows()).toMatchObject([{ actor_user_id: f.owner }]);
});

import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { machine, start } from "../test-helpers/run-lease.testkit";
import {
  pane,
  twoPersonSession,
  type ObservedTurn,
  type TwoPersonSession,
} from "../test-helpers/two-person-session.testkit";

const readAnchors = "CODECAST_SESSION_READ_ANCHORS";
const readAnchorsBefore = process.env[readAnchors];

beforeEach(() => {
  process.env[readAnchors] = "1";
  setSystemTime(new Date(start));
});

afterEach(() => {
  if (readAnchorsBefore === undefined) delete process.env[readAnchors];
  else process.env[readAnchors] = readAnchorsBefore;
  setSystemTime();
});

async function ownerStartsAndTeammateOpens(s: TwoPersonSession) {
  expect(await s.send("owner", "fix-login-test")).toMatchObject({
    status: "acknowledged",
  });
  const first = await s.deliverNext({
    delivery_id: "fix-login-test",
    intent: "queue",
  });
  const turn = await s.startTurn("turn-1", s.ownerId);
  await first.settle();
  expect(await s.mine("owner")).toMatchObject({ rung: "owner" });
  expect(await s.mine("teammate")).toMatchObject({
    rung: "drive",
    access: "team",
    set_by_owner: false,
  });
  expect(await s.steerState("teammate")).toMatchObject({
    owner: false,
    turn,
    holder: { id: s.ownerId, name: "Owner" },
    baton_token: null,
    can_send: true,
    can_steer: false,
    can_take_over: false,
  });
  expect(await s.steerState("owner")).toMatchObject({
    owner: true,
    holder: { id: s.ownerId },
    can_steer: true,
    can_take_over: true,
  });
  return turn;
}

async function bothTypeAtOnce(s: TwoPersonSession, turn: ObservedTurn) {
  const [teammateSend, ownerSend] = await Promise.all([
    s.send("teammate", "teammate-steer", turn),
    s.send("owner", "owner-steer", turn),
  ]);
  expect(await s.steerState("teammate")).toMatchObject({
    holder: { id: s.ownerId },
    baton_token: 1,
    can_steer: false,
    queue: { items: [{ sender: s.teammateId }] },
  });
  expect(await s.steerState("owner")).toMatchObject({
    holder: { id: s.ownerId },
    can_steer: true,
    queue: { others_waiting: true },
  });
  const admitted = await s.rows();
  expect(admitted.claim).toMatchObject({ holder: s.ownerId, token: 1 });
  expect(admitted.projection?.open_turn?.baton_converted).toBe(true);
  expect(admitted.messages.map(admission)).toEqual([
    ["fix-login-test", "queue", "delivered"],
    ["teammate-steer", "queue", "pending"],
    ["owner-steer", "steer", "pending"],
  ]);
  expect(await s.send("owner", "owner-steer", turn)).toEqual(ownerSend);
  expect(await s.send("teammate", "teammate-steer", turn)).toEqual(
    teammateSend,
  );
  expect(await s.rows()).toEqual(admitted);

  const steer = await s.deliverNext({
    delivery_id: "owner-steer",
    intent: "steer",
  });
  await steer.settle();
  expect(await s.nextPermit()).toMatchObject({ status: "empty" });
  await s.endTurn(turn.id);
  const queued = await s.deliverNext({
    delivery_id: "teammate-steer",
    intent: "queue",
  });
  const next = await s.startTurn("turn-2", s.teammateId);
  await queued.settle();
  expect(await s.nextPermit()).toMatchObject({ status: "empty" });
  const delivered = await s.rows();
  expect(delivered.messages.map(admission)).toEqual([
    ["fix-login-test", "queue", "delivered"],
    ["teammate-steer", "queue", "delivered"],
    ["owner-steer", "steer", "delivered"],
  ]);
  expect(
    delivered.attempts.map(({ delivery_id, state }) => [delivery_id, state]),
  ).toEqual([
    ["fix-login-test", "delivered"],
    ["owner-steer", "delivered"],
    ["teammate-steer", "delivered"],
  ]);
  return next;
}

async function staleTurnIsRefused(s: TwoPersonSession, ended: ObservedTurn) {
  const before = await s.rows();
  for (const who of ["owner", "teammate"] as const)
    await expect(s.send(who, `${who}-late`, ended)).rejects.toThrow(
      "STALE_TURN",
    );
  expect(await s.rows()).toEqual(before);
}

async function teammateGetsTypeAndWatches(s: TwoPersonSession) {
  expect(
    await s.teammate.mutation(api.participants.request, {
      ...s.target,
      rung: "type",
    }),
  ).toEqual({ status: "requested", rung: "drive" });
  const [request] = await s.owner.query(api.participants.requests, s.target);
  expect(request).toMatchObject({
    user_id: s.teammateId,
    requested_rung: "type",
  });
  expect(await s.teammate.query(api.participants.requests, s.target)).toEqual(
    [],
  );
  expect(await s.teammate.query(api.terminalWatch.status, s.target)).toBeNull();
  expect(await s.grant(s.teammateId, "type", request!.requested_at)).toEqual({
    status: "granted",
    rung: "type",
  });
  expect(await s.mine("teammate")).toMatchObject({
    rung: "type",
    requested_rung: null,
    set_by_owner: true,
  });

  const share = await s.teammate.mutation(api.terminalWatch.open, s.target);
  if (!share) throw new Error("Expected a terminal share");
  expect(
    JSON.parse((await s.terminal.lastCommand())!.args!).team_watch,
  ).toMatchObject({ target: pane, bind: true, share });
  expect(await s.terminal.bind(share)).toBe(true);
  const lease = { ...s.target, share };
  expect(
    await s.teammate.mutation(api.terminalWatch.watch, {
      ...lease,
      renew: false,
    }),
  ).toBe(true);
  const stream = await s.terminal.lastCommand();
  expect(stream).toMatchObject({
    command: "stream_pane",
    user_id: s.ownerId,
    target_device_id: machine,
  });
  const { stream_id } = JSON.parse(stream!.args!).team_watch;
  expect(await s.terminal.push(share, stream_id, "$ bun test")).toEqual({
    stop: false,
  });
  expect(await s.teammate.query(api.terminalWatch.screen, lease)).toMatchObject(
    { text: "$ bun test" },
  );
  expect(await s.owner.query(api.terminalWatch.watchers, s.target)).toEqual([
    expect.objectContaining({ user_id: s.teammateId, name: "Teammate" }),
  ]);
  return { lease, stream_id };
}

function typingDesk(s: TwoPersonSession) {
  const paneArgs = { ...s.target, pane_instance: 1 };
  const poll = (ack?: { sequence: number; token: number | null }) =>
    s.t.mutation(api.terminalInput.cliPoll, {
      ...s.terminal.machine,
      pane_instance: 1,
      ...(ack ? { ack } : {}),
    });
  const focus = (who: "owner" | "teammate", expected_token: number) =>
    s.person(who).mutation(api.terminalInput.focus, {
      ...paneArgs,
      request_id: `${who}-${expected_token}`,
      expected_token,
    });
  const type = (who: "owner" | "teammate", token: number, data: string) =>
    s.person(who).mutation(api.terminalInput.send, {
      ...paneArgs,
      token,
      data,
    });
  const release = (who: "owner" | "teammate", token: number) =>
    s.person(who).mutation(api.terminalInput.release, { ...paneArgs, token });
  const takeKeys = async (who: "owner" | "teammate", expected: number) => {
    expect(await focus(who, expected - 1)).toMatchObject({
      status: "held",
      token: expected,
    });
    const control = await poll();
    if (control.status !== "ok") throw new Error("Expected a control message");
    expect(control.control).toMatchObject({ token: expected });
    expect(
      await poll({ sequence: control.control.sequence, token: expected }),
    ).toMatchObject({ status: "ok" });
    return control.control.sequence;
  };
  return { poll, focus, type, release, takeKeys };
}

async function oneTypistAtATime(s: TwoPersonSession) {
  expect(
    await s.t.mutation(api.terminalInput.cliReportPane, {
      ...s.terminal.machine,
      pane_instance: 1,
      observation: "started",
      watch_pane_instance: "pane-generation",
    }),
  ).toMatchObject({ status: "ok" });
  const desk = typingDesk(s);
  await desk.takeKeys("teammate", 1);
  expect(await desk.focus("owner", 1)).toMatchObject({ status: "busy" });
  expect(await desk.type("owner", 1, "71")).toMatchObject({ status: "stale" });
  expect(await desk.type("teammate", 1, "6c73")).toEqual({
    status: "accepted",
  });
  expect(await desk.poll()).toMatchObject({
    input: { pane_instance: 1, token: 1, data: "6c73" },
  });
  expect(await desk.poll()).not.toHaveProperty("input");
  expect(await desk.release("teammate", 1)).toMatchObject({
    status: "cleared",
  });
  await desk.takeKeys("owner", 2);
  expect(await desk.type("teammate", 1, "71")).toMatchObject({
    status: "stale",
  });
  expect(await desk.type("owner", 2, "0d")).toEqual({ status: "accepted" });
  expect(await desk.poll()).toMatchObject({ input: { token: 2, data: "0d" } });
  expect(await desk.release("owner", 2)).toMatchObject({ status: "cleared" });
  const sequence = await desk.takeKeys("teammate", 3);
  expect(await desk.type("teammate", 3, "6c")).toEqual({ status: "accepted" });
  return { desk, sequence };
}

async function ownerRevokesType(
  s: TwoPersonSession,
  lease: {
    conversation_id: Id<"conversations">;
    share: Id<"terminal_watch_shares">;
  },
  stream_id: string,
  typing: Awaited<ReturnType<typeof oneTypistAtATime>>,
) {
  expect(await s.lower(s.teammateId, "drive")).toEqual({
    status: "lowered",
    rung: "drive",
  });
  expect(await s.mine("teammate")).toMatchObject({ rung: "drive" });
  expect(await s.teammate.query(api.terminalWatch.screen, lease)).toBeNull();
  expect(
    await s.teammate.mutation(api.terminalWatch.watch, {
      ...lease,
      renew: true,
    }),
  ).toBe(false);
  expect(await s.terminal.push(lease.share, stream_id, "$ secret")).toEqual({
    stop: true,
  });
  const { desk } = typing;
  expect(await desk.type("teammate", 3, "6c")).toMatchObject({
    status: "stale",
  });
  expect(await desk.focus("teammate", 3)).toMatchObject({
    status: "forbidden",
  });
  const stopped = await desk.poll();
  if (stopped.status !== "ok") throw new Error("Expected the revoke control");
  expect(stopped.control.token).toBeNull();
  expect(stopped.control.sequence).toBeGreaterThan(typing.sequence);
  expect(stopped).not.toHaveProperty("input");
}

const routine = { answers: { choice: { answers: ["Unit tests only"] } } };
const approval = { behavior: "allow" } as const;
const closed =
  "The prompt has closed or you no longer have permission to answer it.";

async function teammateTakesTheBaton(s: TwoPersonSession, turn: ObservedTurn) {
  await s.advance(31_000);
  expect(await s.send("teammate", "teammate-drives", turn)).toMatchObject({
    status: "acknowledged",
  });
  expect((await s.rows()).claim).toMatchObject({
    holder: s.teammateId,
    token: 2,
  });
  expect(await s.steerState("teammate")).toMatchObject({
    holder: { id: s.teammateId, name: "Teammate" },
    baton_token: 2,
    can_steer: true,
  });
  const steer = await s.deliverNext({
    delivery_id: "teammate-drives",
    intent: "steer",
  });
  await steer.settle();
  await s.transcript("user", "teammate-drives");
  await s.transcript("assistant", "Running only the unit tests.");
}

async function promptsGoToTheRightPerson(
  s: TwoPersonSession,
  turn: ObservedTurn,
) {
  await s.append(
    s.event(turn.id, {
      kind: "prompt.opened",
      body: {
        prompt_id: "routine",
        kind: "question",
        summary: "Choose the scope",
      },
    }),
    s.event(turn.id, {
      kind: "context",
      body: {
        data: {
          prompt_id: "routine",
          questions: [{ id: "choice", is_secret: false }],
        },
      },
    }),
    s.event(turn.id, {
      kind: "prompt.opened",
      body: {
        prompt_id: "permission",
        kind: "permission",
        summary: "Modify deployment settings",
      },
    }),
  );
  const answerers = async (who: "owner" | "teammate") =>
    Object.fromEntries(
      (await s.promptFeed(who)).prompts.map((prompt) => [
        prompt.prompt_id,
        prompt.answerer,
      ]),
    );
  expect(await answerers("teammate")).toEqual({
    routine: { name: "Teammate", can_answer: true },
    permission: { name: "Owner", can_answer: false },
  });
  expect(await answerers("owner")).toEqual({
    routine: { name: "Teammate", can_answer: false },
    permission: { name: "Owner", can_answer: true },
  });
  await expect(
    s.answerPrompt("owner", turn.id, "routine", routine),
  ).rejects.toThrow(closed);
  await expect(
    s.answerPrompt("teammate", turn.id, "permission", approval),
  ).rejects.toThrow(closed);
  await s.answerPrompt("teammate", turn.id, "routine", routine);
  expect(await s.nextPromptAnswer()).toMatchObject({
    name: "prompt_answer",
    expected: { kind: "prompt", prompt_id: "routine" },
    args: { by: { kind: "person", id: s.teammateId }, answer: routine },
  });
  await settlePrompt(s, turn, "routine", s.teammateId, routine);
  expect(await answerers("teammate")).toEqual({
    permission: { name: "Owner", can_answer: false },
  });
}

function settlePrompt(
  s: TwoPersonSession,
  turn: ObservedTurn,
  prompt_id: string,
  by: Id<"users">,
  answer: typeof routine | typeof approval,
) {
  return s.append(
    s.event(turn.id, {
      kind: "prompt.settled",
      body: { prompt_id, by: { kind: "person", id: by }, answer },
    }),
  );
}

async function ownerAnswersPermission(s: TwoPersonSession, turn: ObservedTurn) {
  await s.answerPrompt("owner", turn.id, "permission", approval);
  expect(await s.nextPromptAnswer()).toMatchObject({
    expected: { kind: "prompt", prompt_id: "permission" },
    args: { by: { kind: "person", id: s.ownerId }, answer: approval },
  });
  await settlePrompt(s, turn, "permission", s.ownerId, approval);
  expect(await s.nextPromptAnswer()).toMatchObject({ status: "empty" });
  expect((await s.promptFeed("teammate")).prompts).toEqual([]);
  expect(
    (await s.teammate.query(api.lateJoinSummary.get, s.target))?.open_prompt,
  ).toBeNull();
}

async function teammateReadsTheOpening(s: TwoPersonSession) {
  const opening = await s.transcript("user", "fix-login-test");
  await s.transcript("assistant", "Looking at the login test.");
  const view_id = await s.teammate.mutation(
    api.conversationReadAnchors.begin,
    s.target,
  );
  expect(
    await s.teammate.mutation(api.conversationReadAnchors.save, {
      ...s.target,
      view_id: view_id!,
      sequence: 1,
      message_id: opening,
      offset: 1,
    }),
  ).toBe("saved");
  return opening;
}

async function lateJoinSummary(s: TwoPersonSession, opening: Id<"messages">) {
  expect(
    await s.teammate.query(api.lateJoinSummary.get, s.target),
  ).toMatchObject({
    anchor: { message_id: opening, offset: 1 },
    new_turns: 1,
    can_open_decisions: true,
    open_prompt: { kind: "permission", source: "fenced_turn" },
  });
  expect(await s.owner.query(api.lateJoinSummary.get, s.target)).toBeNull();
}

async function ownerTakesOverAndReleases(
  s: TwoPersonSession,
  turn: ObservedTurn,
) {
  const takeover = (expected_holder: Id<"users">, expected_token: number) =>
    s.owner.mutation(api.collab.takeOverSteer, {
      ...s.target,
      expected: turn,
      expected_holder,
      expected_token,
    });
  expect(
    await s.teammate.mutation(api.collab.takeOverSteer, {
      ...s.target,
      expected: turn,
      expected_holder: s.teammateId,
      expected_token: 2,
    }),
  ).toEqual({ status: "refused" });
  expect(await takeover(s.teammateId, 1)).toEqual({ status: "stale" });
  const taken = await takeover(s.teammateId, 2);
  expect(taken.status).toBe("granted");
  expect(await takeover(s.teammateId, 2)).toEqual(taken);
  expect(await s.steerState("teammate")).toMatchObject({
    holder: { id: s.ownerId },
    can_steer: false,
  });
  expect(
    await s.teammate.mutation(api.steerBaton.renew, { ...s.target, token: 2 }),
  ).toEqual({ status: "stale" });
  expect(await s.send("teammate", "after-takeover", turn)).toMatchObject({
    status: "acknowledged",
  });
  const fence = await s.nextPermit();
  if (fence.status !== "takeover_fence")
    throw new Error("Expected a takeover fence");
  expect(fence).toMatchObject({
    fence_id: taken.fence_id,
    baton_token: 2,
    new_baton_token: 3,
  });
  const ack = {
    fence_id: fence.fence_id,
    turn: fence.turn,
    baton_token: fence.baton_token,
  };
  expect(await s.edge("takeover.ack", ack)).toMatchObject({
    status: "recorded",
  });
  expect(await s.edge("takeover.ack", ack)).toMatchObject({
    status: "duplicate",
  });
  expect(await s.steerState("owner")).toMatchObject({
    holder: { id: s.ownerId },
    baton_token: 3,
    takeover_pending: false,
    can_steer: true,
  });
  expect(await s.send("owner", "owner-after-takeover", turn)).toMatchObject({
    status: "acknowledged",
  });
  const steer = await s.deliverNext({
    delivery_id: "owner-after-takeover",
    intent: "steer",
  });
  await steer.settle();

  expect(
    await s.teammate.mutation(api.steerBaton.release, {
      ...s.target,
      token: 3,
    }),
  ).toEqual({ status: "stale" });
  expect(
    await s.owner.mutation(api.steerBaton.release, { ...s.target, token: 3 }),
  ).toEqual({ status: "released" });
  expect((await s.rows()).claim?.holder).toBeUndefined();
  expect(await s.send("teammate", "teammate-again", turn)).toMatchObject({
    status: "acknowledged",
  });
  expect((await s.rows()).claim).toMatchObject({
    holder: s.teammateId,
    token: 4,
  });
  const again = await s.deliverNext({
    delivery_id: "teammate-again",
    intent: "steer",
  });
  await again.settle();
  await s.endTurn(turn.id);
  const waited = await s.deliverNext({
    delivery_id: "after-takeover",
    intent: "queue",
  });
  await waited.settle();
  const final = await s.rows();
  const deliveries = final.attempts.map(({ delivery_id }) => delivery_id);
  expect(new Set(deliveries).size).toBe(deliveries.length);
  expect(
    final.messages.map(({ client_id, delivery_status }) => [
      client_id,
      delivery_status,
    ]),
  ).toEqual(
    [
      "fix-login-test",
      "teammate-steer",
      "owner-steer",
      "teammate-drives",
      "after-takeover",
      "owner-after-takeover",
      "teammate-again",
    ].map((id) => [id, "delivered"]),
  );
}

function admission(row: {
  client_id?: string;
  delivery_intent?: string;
  delivery_status?: string;
}) {
  return [row.client_id, row.delivery_intent, row.delivery_status];
}

test("two people share one session from the first send to a takeover", async () => {
  const s = await twoPersonSession();
  const turn1 = await ownerStartsAndTeammateOpens(s);
  const opening = await teammateReadsTheOpening(s);
  const turn2 = await bothTypeAtOnce(s, turn1);
  await staleTurnIsRefused(s, turn1);
  const { lease, stream_id } = await teammateGetsTypeAndWatches(s);
  const typing = await oneTypistAtATime(s);
  await ownerRevokesType(s, lease, stream_id, typing);
  await teammateTakesTheBaton(s, turn2);
  await promptsGoToTheRightPerson(s, turn2);
  await lateJoinSummary(s, opening);
  await ownerAnswersPermission(s, turn2);
  await ownerTakesOverAndReleases(s, turn2);
}, 30_000);

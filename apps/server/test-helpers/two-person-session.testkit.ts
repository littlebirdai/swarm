import {
  DEVICE_BOUND_TOKEN_PREFIX,
  presentToken,
} from "@platform/auth/tokenFormat";
import { expect, setSystemTime } from "bun:test";
import {
  STEER_BATON_CAPABILITY,
  TAKEOVER_FENCE_CAPABILITY,
  type CanonicalEvent,
} from "@codecast/edge-contract";
import { asUser } from "./database.testkit";
import { fixtureRows } from "./rows.testkit";
import { boot, machine, setupRunLease, start } from "./run-lease.testkit";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { EXECUTION_PROTOCOL_CAPABILITIES } from "../convex/executionBindings";

export const pane = "cc-two-person";
const terminalSecret = DEVICE_BOUND_TOKEN_PREFIX + "two-person-daemon";
const terminalToken = presentToken(terminalSecret, machine);

export type ObservedTurn = { id: string; run: number; start_event_seq: number };
type Answer = NonNullable<Doc<"pending_permissions">["answer"]>;
type Rung = "view" | "suggest" | "drive" | "type";

export async function twoPersonSession() {
  const f = await setupRunLease();
  const ids = await f.t.run(async ({ db }) => {
    const rows = fixtureRows(db, "two person session");
    const team = await rows.team();
    const teammate = await rows.user({ name: "Teammate" });
    await db.patch(f.owner, { name: "Owner" });
    await rows.membership(f.owner, team, { visibility: "full", role: "admin" });
    await rows.membership(teammate, team);
    await db.patch(f.conversation, {
      team_id: team,
      is_private: false,
      team_visibility: "full",
      session_id: "two-person-session",
    });
    await db.patch(f.binding, {
      capabilities: [
        ...EXECUTION_PROTOCOL_CAPABILITIES,
        STEER_BATON_CAPABILITY,
        TAKEOVER_FENCE_CAPABILITY,
      ],
    });
    await db.delete(f.message);
    await db.patch(f.head, { next_conversation_sequence: 1 });
    const token = await rows.token(f.owner, terminalSecret);
    await db.patch(token, { device_id: machine });
    await rows.device(f.owner, { device_id: machine });
    await rows.session(f.owner, {
      session_id: "two-person-session",
      conversation_id: f.conversation,
      tmux_session: pane,
      agent_started_at: 100,
    });
    return { team, teammate };
  });
  const lease = await f.claim("two-person-run");
  if (lease.status !== "granted") throw new Error("Expected a run lease");
  const fencing_token = lease.fencing_token;
  const run = {
    v: 1 as const,
    bearer: f.bearer,
    session: f.conversation,
    run: lease.run,
    fencing_token,
  };
  const target = { conversation_id: f.conversation };
  const owner = asUser(f.t, f.owner);
  const teammate = asUser(f.t, ids.teammate);
  const person = (who: "owner" | "teammate") =>
    who === "owner" ? owner : teammate;
  const userId = (who: "owner" | "teammate") =>
    who === "owner" ? f.owner : ids.teammate;

  const send = (
    who: "owner" | "teammate",
    client_id: string,
    observed_turn?: ObservedTurn,
  ) =>
    person(who).mutation(api.pendingMessages.sendMessageV2, {
      ...target,
      command_id: client_id,
      client_id,
      content: client_id,
      ...(observed_turn ? { observed_turn } : {}),
    });

  let seq = 0;
  const event = (
    turn: string | null,
    payload: Pick<CanonicalEvent, "kind" | "body">,
  ) =>
    ({
      v: 1,
      session: f.conversation,
      run: run.run,
      turn,
      seq: ++seq,
      at: Date.now(),
      source: "provider",
      ...payload,
    }) as CanonicalEvent;
  const append = async (...events: CanonicalEvent[]) =>
    expect(
      await f.t.mutation(internal.edgeRunLease.append, {
        ...f.requestFence(fencing_token),
        events_json: JSON.stringify(events),
      }),
    ).toMatchObject({ status: "appended" });
  const startTurn = async (id: string, starter: Id<"users">) => {
    const opened = event(id, {
      kind: "turn.started",
      body: { starter: { kind: "person", id: starter } },
    } as Pick<CanonicalEvent, "kind" | "body">);
    await append(opened);
    return { id, run: run.run, start_event_seq: opened.seq };
  };
  const endTurn = (id: string) =>
    append(
      event(id, {
        kind: "turn.ended",
        body: { reason: "completed" },
      } as Pick<CanonicalEvent, "kind" | "body">),
    );

  const nextPermit = () => f.t.mutation(internal.edgeDelivery.next, run);
  const deliverNext = async (expected: {
    delivery_id: string;
    intent: "steer" | "queue";
  }) => {
    const permit = await nextPermit();
    expect(permit).toMatchObject({ status: "permit", ...expected });
    if (permit.status !== "permit") throw new Error("Expected a permit");
    const delivery = {
      ...run,
      attempt_id: permit.attempt_id,
      delivery_id: permit.delivery_id,
      seq: permit.seq,
      intent: permit.intent,
      sender: permit.sender,
    };
    expect(
      await f.t.mutation(internal.edgeDelivery.start, delivery),
    ).toMatchObject({ status: "started" });
    return {
      permit,
      settle: async () =>
        expect(
          await f.t.mutation(internal.edgeDelivery.settle, {
            ...delivery,
            outcome: "applied",
          }),
        ).toMatchObject({ status: "recorded" }),
    };
  };

  const edge = async (verb: string, body: object) => {
    const response = await f.t.fetch(`/edge/v1/${verb}`, {
      method: "POST",
      headers: { authorization: `Bearer ${f.bearer}` },
      body: JSON.stringify({
        v: 1,
        session: f.conversation,
        run: run.run,
        fencing_token,
        ...body,
      }),
    });
    expect(response.status).toBe(200);
    return response.json();
  };

  const steerState = (who: "owner" | "teammate") =>
    person(who).query(api.collab.steerClaimState, target);
  const mine = (who: "owner" | "teammate") =>
    person(who).query(api.participants.mine, target);
  const grant = (
    user_id: Id<"users">,
    rung: Rung,
    requested_at: number | null,
  ) =>
    owner.mutation(api.participants.grant, {
      ...target,
      user_id,
      rung,
      requested_at,
    });
  const lower = (user_id: Id<"users">, rung: Rung) =>
    owner.mutation(api.participants.lower, { ...target, user_id, rung });

  const promptFeed = (who: "owner" | "teammate") =>
    person(who).query(api.permissions.getPendingPermissions, target);
  const openApproval = (
    turn: string,
    id: string,
    kind: "question_routine" | "permission",
  ) =>
    f.t.mutation(api.approvalDecisions.decide, {
      ...target,
      api_token: f.bearer,
      run_id: `fenced:${run.run}`,
      fencing_token,
      request_key: id,
      stage: "provider_asked",
      kind,
      tool_name: kind === "permission" ? "Edit" : "AskUserQuestion",
      tool_call_id: id,
      arguments_preview: id,
      aspects:
        kind === "permission"
          ? [
              {
                class: "protected",
                permission: "edit",
                patterns: ["/tmp/settings"],
                always: [],
              },
            ]
          : [
              {
                class: "question",
                permission: "question",
                patterns: [],
                always: [],
              },
            ],
      ...(kind === "question_routine" && {
        question: {
          type: "input",
          summary: "Choose the scope",
          questions: [
            {
              id: "choice",
              label: "Test scope",
              options: [{ id: "choice#0", label: "Unit tests only" }],
            },
          ],
        },
      }),
      fenced_prompt_id: id,
      fenced_prompt_turn_id: turn,
    });
  const answerPrompt = async (
    who: "owner" | "teammate",
    _turn: string,
    prompt: string,
    answer: Answer,
  ) => {
    const card = (await promptFeed(who)).find(
      (row) => "tool_call_id" in row && row.tool_call_id === prompt,
    );
    if (!card) throw new Error("Expected an approval card");
    return person(who).mutation(api.approvalDecisions.answer, {
      card_id: card._id,
      answer,
      remember: false,
      prompt_digest: card.prompt_digest,
    });
  };
  const nextPromptAnswer = () =>
    f.t.mutation(internal.permissions.nextEdgePromptAnswer, {
      bearer: f.bearer,
      machine,
      boot,
    });

  const terminal = {
    machine: {
      ...target,
      api_token: terminalToken,
      device_id: machine,
      agent_started_at: 100,
    },
    bind: (share: Id<"terminal_watch_shares">) =>
      f.t.mutation(api.terminalWatch.cliBind, {
        api_token: terminalToken,
        device_id: machine,
        share,
        pane_instance: "pane-generation",
      }),
    push: (
      share: Id<"terminal_watch_shares">,
      stream_id: string,
      frame: string,
    ) =>
      f.t.mutation(api.terminalWatch.cliPush, {
        api_token: terminalToken,
        device_id: machine,
        share,
        stream_id,
        pane_instance: "pane-generation",
        frame,
      }),
    lastCommand: () =>
      f.t.run(({ db }) => db.query("daemon_commands").order("desc").first()),
  };

  const advance = async (ms: number) => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      setSystemTime(new Date(Math.min(until, Date.now() + 10_000)));
      expect(
        await f.t.mutation(
          internal.edgeRunLease.renew,
          f.requestFence(fencing_token),
        ),
      ).toMatchObject({ status: "renewed" });
    }
  };

  const transcript = (role: "user" | "assistant", content: string) =>
    f.t.run((ctx) =>
      fixtureRows(ctx.db, `two person transcript ${content}`).message(
        f.conversation,
        {
          role,
          content,
          timestamp: Date.now(),
          ...(role === "user" ? { nav_prompt: true as const } : {}),
        },
      ),
    );

  const rows = () =>
    f.t.run(async ({ db }) => ({
      messages: await db
        .query("pending_messages")
        .withIndex("by_conversation_sequence", (q) =>
          q.eq("conversation_id", f.conversation),
        )
        .collect(),
      claim: await db
        .query("claims")
        .filter((q) => q.eq(q.field("kind"), "steer"))
        .unique(),
      attempts: await db.query("delivery_attempts").collect(),
      projection: await db.query("run_turn_projections").unique(),
    }));

  return {
    ...f,
    ownerId: f.owner,
    teammateId: ids.teammate,
    team: ids.team,
    start,
    run,
    target,
    owner,
    teammate,
    person,
    userId,
    send,
    event,
    append,
    startTurn,
    endTurn,
    nextPermit,
    deliverNext,
    edge,
    steerState,
    mine,
    grant,
    lower,
    promptFeed,
    openApproval,
    answerPrompt,
    nextPromptAnswer,
    terminal,
    advance,
    transcript,
    rows,
  };
}

export type TwoPersonSession = Awaited<ReturnType<typeof twoPersonSession>>;

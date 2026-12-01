import { cardPromptDigest } from "./approval-card-digest.testkit";
import { afterEach, beforeEach, expect, setSystemTime } from "bun:test";
import {
  parseCommandsNextResponse,
  type CanonicalEvent,
} from "@codecast/edge-contract";
import type { FunctionArgs } from "convex/server";
import { api, internal } from "../convex/_generated/api";
import { asUser } from "./database.testkit";
import { boot, machine, setupRunLease, start } from "./run-lease.testkit";

export function installEdgePromptTestClock() {
  beforeEach(() => {
    setSystemTime(new Date(start));
  });
  afterEach(() => {
    setSystemTime();
  });
}

export async function edgePromptFixture(
  kind: "question" | "permission" = "question",
) {
  const f = await setupRunLease();
  const browser = asUser(f.t, f.owner);
  const lease = await f.claim("prompt-lease");
  if (lease.status !== "granted") throw new Error("Expected run lease");

  const target = {
    conversation_id: f.conversation,
    run: 1,
    turn_id: "turn",
    prompt_id: "active-prompt",
  };
  const base = {
    v: 1,
    session: f.conversation,
    run: target.run,
    source: "provider",
    turn: target.turn_id,
    at: start,
  } as const;
  const append = async (
    events: CanonicalEvent[],
    token = lease.fencing_token,
  ) => {
    expect(
      await f.t.mutation(internal.edgeRunLease.append, {
        ...f.requestFence(token),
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
      body: { prompt_id: target.prompt_id, kind },
    },
  ]);
  const leaseRow = await f.t.run(({ db }) => db.query("run_leases").unique());
  if (!leaseRow) throw new Error("Expected lease row");
  const address = { ...target, lease_id: leaseRow._id };
  const createCard = async (
    key: string,
    fencingToken = lease.fencing_token,
  ) => {
    const question = kind === "question";
    const result = await f.t.mutation(api.approvalDecisions.decide, {
      conversation_id: f.conversation,
      api_token: f.bearer,
      run_id: "fenced:1",
      request_key: key,
      fencing_token: fencingToken,
      stage: "provider_asked",
      kind: question ? "question_routine" : "permission",
      aspects: [
        {
          class: question ? "question" : "plain",
          permission: question ? "question" : "bash",
          patterns: question ? [] : ["git status"],
          always: question ? [] : ["git status"],
        },
      ],
      tool_name: question ? "AskUserQuestion" : "Bash",
      arguments_preview: "A test request",
      question: question
        ? {
            type: "input",
            summary: "A question",
            questions: [
              { id: "question-id", label: "A question", allow_text: true },
            ],
          }
        : undefined,
      fenced_prompt_id: target.prompt_id,
      fenced_prompt_turn_id: target.turn_id,
    });
    if (result.outcome !== "ask" || !result.card_id)
      throw new Error(`Expected an approval card: ${JSON.stringify(result)}`);
    return result.card_id;
  };
  const cardId = await createCard("request");
  const rows = () =>
    f.t.run(({ db }) => db.query("edge_prompt_answers").collect());
  const post = (name: string, body: unknown, bearer = f.bearer) =>
    f.t.fetch(`/edge/v1/${name}`, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}` },
      body: JSON.stringify(body),
    });
  const next = async (
    bearer = f.bearer,
    requestedBoot = boot,
    requestedMachine = machine,
  ) => {
    const response = await post(
      "commands.next",
      {
        v: 1,
        machine: requestedMachine,
        boot: requestedBoot,
      },
      bearer,
    );
    expect(response.status).toBe(200);
    const parsed = parseCommandsNextResponse(await response.json());
    if (!parsed.ok) throw new Error(JSON.stringify(parsed));
    return parsed.value;
  };
  return {
    ...f,
    browser,
    target,
    address,
    lease,
    base,
    append,
    next,
    post,
    cardId,
    createCard,
    answer: async (
      answer: FunctionArgs<typeof api.approvalDecisions.answer>["answer"] = {
        type: "deny",
      },
    ) => {
      const outcome = await browser.mutation(api.approvalDecisions.answer, {
        card_id: cardId,
        prompt_digest: await cardPromptDigest(f.t, cardId),
        answer,
        remember: false,
      });
      if (outcome.status !== "accepted") throw new Error(outcome.code);
      const [answerRow] = await rows();
      if (!answerRow) throw new Error("Expected answer row");
      return answerRow._id;
    },
    rows,
  };
}

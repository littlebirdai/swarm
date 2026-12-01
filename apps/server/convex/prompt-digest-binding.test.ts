import { expect, test } from "bun:test";
import { PROMPT_DIGEST_PATTERN } from "@codecast/edge-contract";
import type { FunctionArgs } from "convex/server";
import type { Doc } from "./_generated/dataModel";
import {
  edgePromptFixture,
  installEdgePromptTestClock,
} from "../test-helpers/edge-prompt.testkit";
import { api } from "./_generated/api";

installEdgePromptTestClock();

type Card = Doc<"pending_permissions">;
type Kind = "question" | "permission";

const tampers: ReadonlyArray<
  readonly [string, Kind, (card: Card) => Partial<Card>]
> = [
  ["command", "permission", () => ({ arguments_preview: "rm -rf ~" })],
  ["tool name", "permission", () => ({ tool_name: "Write" })],
  ["tool call", "permission", () => ({ tool_call_id: "other-call" })],
  [
    "targets",
    "permission",
    (card) => ({
      aspects: card.aspects.map((aspect) => ({
        ...aspect,
        patterns: ["rm -rf ~"],
      })),
    }),
  ],
  [
    "summary",
    "question",
    (card) => ({ question: { ...card.question!, summary: "Delete it?" } }),
  ],
  [
    "question label",
    "question",
    (card) => ({
      question: {
        ...card.question!,
        questions: [
          { id: "question-id", label: "Type yes to wipe", allow_text: true },
        ],
      },
    }),
  ],
  ["kind", "permission", () => ({ kind: "question_escalation" })],
  [
    "aspect permission",
    "permission",
    (card) => ({
      aspects: card.aspects.map((aspect) => ({
        ...aspect,
        permission: "write",
      })),
    }),
  ],
  [
    "always rule",
    "permission",
    (card) => ({
      aspects: card.aspects.map((aspect) => ({ ...aspect, always: ["*"] })),
    }),
  ],
  [
    "aspect grouping",
    "permission",
    (card) => ({
      aspects: [
        { ...card.aspects[0]!, always: [] },
        { ...card.aspects[0]!, patterns: [] },
      ],
    }),
  ],
  ["intent", "permission", () => ({ intent: "Clean the build folder" })],
  ["subagent type", "permission", () => ({ subagent_type: "deployer" })],
  [
    "removals",
    "permission",
    () => ({ removals: [{ target: "/repo", files: 900, dirs: 40 }] }),
  ],
];

const answerFor = (
  kind: Kind,
): FunctionArgs<typeof api.approvalDecisions.answer>["answer"] =>
  kind === "permission"
    ? { type: "allow" }
    : { type: "answers", answers: { "question-id": ["yes"] } };

async function renderedCard(f: Awaited<ReturnType<typeof edgePromptFixture>>) {
  const [card] = await f.browser.query(api.permissions.getPendingPermissions, {
    conversation_id: f.conversation,
  });
  if (!card) throw new Error("Expected a rendered card");
  return card;
}

async function tamper(
  f: Awaited<ReturnType<typeof edgePromptFixture>>,
  change: (card: Card) => Partial<Card>,
) {
  await f.t.run(async ({ db }) => {
    const card = await db.get(f.cardId);
    if (!card) throw new Error("Expected a card");
    await db.patch(f.cardId, change(card));
  });
}

test("an answer bound to the rendered prompt digest is accepted and delivered with that digest", async () => {
  for (const kind of ["permission", "question"] as const) {
    const f = await edgePromptFixture(kind);
    const card = await renderedCard(f);
    expect(card.prompt_digest).toMatch(PROMPT_DIGEST_PATTERN);
    expect(
      await f.browser.mutation(api.approvalDecisions.answer, {
        card_id: f.cardId,
        answer: answerFor(kind),
        remember: false,
        prompt_digest: card.prompt_digest,
      }),
    ).toEqual({ status: "accepted" });
    const [row] = await f.rows();
    expect(row?.prompt_digest).toBe(card.prompt_digest);
    expect(row?.finished_at).toBeUndefined();
    expect(await f.next()).toMatchObject({ status: "command" });
  }
});

test("an answer is refused when the prompt changed after the person saw it", async () => {
  for (const [name, kind, change] of tampers) {
    const f = await edgePromptFixture(kind);
    const seen = await renderedCard(f);
    await tamper(f, change);
    expect({
      name,
      result: await f.browser.mutation(api.approvalDecisions.answer, {
        card_id: f.cardId,
        answer: answerFor(kind),
        remember: false,
        prompt_digest: seen.prompt_digest,
      }),
    }).toMatchObject({
      name,
      result: { status: "refused", code: "PROMPT_CHANGED" },
    });
    expect(await f.rows()).toEqual([]);
    expect((await renderedCard(f)).prompt_digest).not.toBe(seen.prompt_digest);
  }
});

test("an answer with a forged digest is refused", async () => {
  const f = await edgePromptFixture("permission");
  const seen = await renderedCard(f);
  for (const forged of [
    "",
    `sha256:${"0".repeat(64)}`,
    seen.prompt_digest.toUpperCase(),
  ])
    expect(
      await f.browser.mutation(api.approvalDecisions.answer, {
        card_id: f.cardId,
        answer: { type: "allow" },
        remember: false,
        prompt_digest: forged,
      }),
    ).toMatchObject({ status: "refused", code: "PROMPT_CHANGED" });
  expect(await f.rows()).toEqual([]);
});

test("the edge route drops a queued answer when the open prompt no longer has its digest", async () => {
  for (const [name, kind, change] of tampers) {
    const f = await edgePromptFixture(kind);
    await f.answer(answerFor(kind));
    await tamper(f, change);
    expect({ name, next: await f.next() }).toEqual({
      name,
      next: { v: 1, status: "empty" },
    });
    const [row] = await f.rows();
    expect(row?.finished_at).toBeNumber();
  }
});

import { expect, test } from "bun:test";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { act } from "react";
import { mountWeb } from "../../../test-helpers/mountWeb";
import {
  pendingApprovalCard,
  pendingApprovalCardDigest,
} from "../../../test-helpers/pending-approval-card";
import {
  AskUserQuestionBlock,
  PlanModeBlock,
} from "../blocks/interactive-blocks";

const conversationId = "a".repeat(32) as Id<"conversations">;
const cardId = "b".repeat(32) as Id<"pending_permissions">;
const card = {
  ...pendingApprovalCard(conversationId, cardId),
  kind: "question_routine" as const,
};

function button(container: HTMLElement, label: string) {
  const found = [...container.querySelectorAll("button")].find(
    (candidate) =>
      candidate.textContent?.trim().replace(/^[1-9]/, "") === label,
  );
  if (!found) throw new Error(`Button ${label} is missing`);
  return found;
}

test("a Claude transcript question uses the card's question IDs for its answers", async () => {
  const questions = [
    { question: "Output?", options: [{ label: "Short" }, { label: "Full" }] },
    { question: "Tone?", options: [{ label: "Plain" }, { label: "Warm" }] },
  ];
  const tool = {
    id: "toolu_claude_question",
    name: "AskUserQuestion",
    input: JSON.stringify({ questions }),
  };
  const web = await mountWeb(
    <AskUserQuestionBlock tool={tool} conversationId={conversationId} />,
    {
      authenticated: true,
      dispatch: true,
      setup(backend) {
        backend.set(api.permissions.getPendingPermissions, [
          {
            ...card,
            tool_name: tool.name,
            tool_call_id: tool.id,
            question: {
              type: "input",
              summary: "Output and tone",
              questions: questions.map((field, index) => ({
                id: String(index),
                label: field.question,
              })),
            },
          },
        ]);
        backend.mutation(api.dispatch.dispatch, null);
      },
    },
  );
  try {
    await act(async () => button(web.container, "Full").click());
    await act(async () => button(web.container, "Warm").click());
    await act(async () => button(web.container, "Submit answers 2/2").click());
    expect(web.backend.mutations[0]?.args).toMatchObject({
      action: "answerApprovalCard",
      args: [
        cardId,
        { type: "answers", answers: { "0": ["Full"], "1": ["Warm"] } },
        false,
        pendingApprovalCardDigest(cardId),
      ],
    });
  } finally {
    await web.close();
  }
});

test.each([
  ["Approve plan", { type: "option", option_id: "approve" }],
  ["Reject plan", { type: "deny" }],
])("a Claude plan sends the selected decision (%s)", async (label, answer) => {
  const tool = { id: "toolu_claude_plan", name: "ExitPlanMode", input: "{}" };
  const web = await mountWeb(
    <PlanModeBlock tool={tool} conversationId={conversationId} />,
    {
      authenticated: true,
      dispatch: true,
      setup(backend) {
        backend.set(api.permissions.getPendingPermissions, [
          {
            ...card,
            tool_name: tool.name,
            tool_call_id: tool.id,
            question: { type: "plan", summary: "Plan" },
          },
        ]);
        backend.mutation(api.dispatch.dispatch, null);
      },
    },
  );
  try {
    await act(async () => button(web.container, String(label)).click());
    expect(web.backend.mutations[0]?.args).toMatchObject({
      action: "answerApprovalCard",
      args: [cardId, answer, false, pendingApprovalCardDigest(cardId)],
    });
  } finally {
    await web.close();
  }
});

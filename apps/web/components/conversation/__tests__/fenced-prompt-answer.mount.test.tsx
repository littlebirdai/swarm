import { expect, test } from "bun:test";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { act } from "react";
import { mountWeb } from "../../../test-helpers/mountWeb";
import {
  pendingApprovalCard,
  pendingApprovalCardDigest,
} from "../../../test-helpers/pending-approval-card";
import { PermissionCard } from "../../permission-card";
import { ModernAskUserQuestion } from "../blocks/modern-ask-user-question";
import { ElicitationCard } from "../elicitation-card";
import { usePendingPermissions } from "../../../hooks/useSyncPendingPermissions";

const conversationId = "a".repeat(32) as Id<"conversations">;
const permissionId = "b".repeat(32) as Id<"pending_permissions">;
const questionCardId = "c".repeat(32) as Id<"pending_permissions">;
function control(container: HTMLElement, text: string) {
  const button = [...container.querySelectorAll("button")].find(
    (entry) => entry.textContent?.trim().replace(/^[1-9]/, "") === text,
  );
  if (!button) throw new Error(`Missing button: ${text}`);
  return button;
}

function Permission() {
  const [card] = usePendingPermissions(conversationId) ?? [];
  return card && <PermissionCard permission={card} />;
}

function FormQuestion() {
  const [card] = usePendingPermissions(conversationId) ?? [];
  return card && <ElicitationCard card={card} />;
}

test("an MCP form submits typed content on its approval card", async () => {
  const web = await mountWeb(<FormQuestion />, {
    authenticated: true,
    dispatch: true,
    setup(backend) {
      backend.set(api.permissions.getPendingPermissions, [
        {
          ...pendingApprovalCard(conversationId, questionCardId),
          kind: "question_routine",
          tool_name: "Elicitation",
          question: {
            type: "form",
            summary: "Report output",
            schema: {
              type: "object",
              required: ["format"],
              properties: {
                format: { type: "string", enum: ["short", "long"] },
              },
            },
          },
        },
      ]);
      backend.mutation(api.dispatch.dispatch, () => null);
    },
  });
  try {
    const accept = control(web.container, "Accept");
    expect(accept.disabled).toBe(true);
    const format = web.container.querySelector("select");
    if (!format) throw new Error("Missing form format field");
    await act(async () => {
      format.value = "short";
      format.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(accept.disabled).toBe(false);
    await act(async () => accept.click());
    expect(web.backend.mutations.at(-1)?.args).toMatchObject({
      action: "answerApprovalCard",
      args: [
        questionCardId,
        { type: "elicitation", action: "accept", content: { format: "short" } },
        false,
        pendingApprovalCardDigest(questionCardId),
      ],
    });
  } finally {
    await web.close();
  }
});

test("a permission submits its card ID once while the answer is in flight", async () => {
  const response = Promise.withResolvers<null>();
  const web = await mountWeb(<Permission />, {
    authenticated: true,
    dispatch: true,
    setup(backend) {
      backend.set(api.permissions.getPendingPermissions, [
        {
          ...pendingApprovalCard(conversationId, permissionId),
          kind: "permission",
          tool_name: "Read",
        },
      ]);
      backend.mutation(api.dispatch.dispatch, () => response.promise);
    },
  });
  try {
    await act(async () => control(web.container, "Approve").click());
    expect(web.backend.mutations).toHaveLength(1);
    expect(web.backend.mutations[0]?.args).toMatchObject({
      action: "answerApprovalCard",
      args: [
        permissionId,
        { type: "allow" },
        false,
        pendingApprovalCardDigest(permissionId),
      ],
    });
    expect(
      web.store.getState().pendingPermissions[permissionId].answer_pending,
    ).toBe(true);
    await act(async () => response.resolve(null));
    expect(
      web.store.getState().pendingPermissions[permissionId],
    ).toBeUndefined();
  } finally {
    response.resolve(null);
    await web.close();
  }
});

const question = {
  id: "output",
  question: "Output format?",
  options: [{ label: "Short" }, { label: "Full" }],
};

test("an open question restores its options after the server refuses an answer", async () => {
  const first = Promise.withResolvers<{
    status: string;
    code: string;
    message: string;
  }>();
  const tool = { id: "owned-question", name: "AskUserQuestion", input: "" };
  const web = await mountWeb(
    <ModernAskUserQuestion
      tool={tool}
      conversationId={conversationId}
      parsedInput={{ fencedTurnId: "turn", questions: [question] }}
    />,
    {
      authenticated: true,
      dispatch: true,
      expectedConsoleErrors: [
        /dispatch failed after retries.*Choose a current option/,
      ],
      setup(backend) {
        backend.set(api.permissions.getPendingPermissions, [
          {
            ...pendingApprovalCard(conversationId, questionCardId),
            kind: "question_routine",
            tool_name: tool.name,
            tool_call_id: tool.id,
            question: {
              type: "input",
              summary: question.question,
              questions: [{ id: question.id, label: question.question }],
            },
          },
        ]);
        let attempt = 0;
        backend.mutation(api.dispatch.dispatch, () =>
          ++attempt === 1 ? first.promise : null,
        );
      },
    },
  );
  try {
    await act(async () => control(web.container, "Full").click());
    expect(web.backend.mutations[0]?.args).toMatchObject({
      action: "answerApprovalCard",
      args: [
        questionCardId,
        { type: "answers", answers: { output: ["Full"] } },
        false,
        pendingApprovalCardDigest(questionCardId),
      ],
    });
    await act(async () =>
      first.resolve({
        status: "refused",
        code: "INVALID_ANSWER",
        message: "Choose a current option.",
      }),
    );
    await act(async () => control(web.container, "Short").click());
    expect(web.backend.mutations[1]?.args).toMatchObject({
      action: "answerApprovalCard",
      args: [
        questionCardId,
        { type: "answers", answers: { output: ["Short"] } },
        false,
        pendingApprovalCardDigest(questionCardId),
      ],
    });
  } finally {
    first.resolve({ status: "refused", code: "INVALID_ANSWER", message: "" });
    await web.close();
  }
});

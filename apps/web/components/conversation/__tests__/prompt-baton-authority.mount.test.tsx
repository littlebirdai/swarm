import { pendingApprovalCardDigest } from "../../../test-helpers/pending-approval-card";
import { expect, test } from "bun:test";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { act } from "react";
import { mountWeb } from "../../../test-helpers/mountWeb";
import { usePendingPermissions } from "../../../hooks/useSyncPendingPermissions";
import { ThemeContext } from "../../ThemeProvider";
import { PermissionCard } from "../../permission-card";
import { ModernAskUserQuestion } from "../blocks/modern-ask-user-question";

const conversationId = "a".repeat(32) as Id<"conversations">;
const permissionId = "c".repeat(32) as Id<"pending_permissions">;
const questionCardId = "d".repeat(32) as Id<"pending_permissions">;
const questionId = "choice";
const query = api.permissions.getPendingPermissions;
const base = {
  _creationTime: 1,
  conversation_id: conversationId,
  status: "pending" as const,
  created_at: 1,
  arguments_preview: "",
  tool_call_id: undefined,
  question: undefined,
};
const question = {
  ...base,
  _id: questionCardId,
  prompt_digest: pendingApprovalCardDigest(questionCardId),
  kind: "question_routine" as const,
  tool_name: "AskUserQuestion",
  tool_call_id: "question",
  question: {
    type: "input" as const,
    summary: "Choose the output",
    questions: [
      {
        id: questionId,
        label: "Choose the output",
        multiple: undefined,
        options: [{ id: "short", label: "Short" }],
      },
    ],
  },
};
const escalation = {
  ...base,
  _id: permissionId,
  prompt_digest: pendingApprovalCardDigest(permissionId),
  kind: "permission" as const,
  tool_name: "Deploy",
};

function Escalation() {
  const [card] = usePendingPermissions(conversationId) ?? [];
  return card && <PermissionCard permission={card} />;
}

function Question() {
  return (
    <ModernAskUserQuestion
      conversationId={conversationId}
      tool={{ id: "question", name: "AskUserQuestion", input: "{}" }}
      parsedInput={{
        fencedTurnId: "turn",
        questions: [
          {
            id: questionId,
            question: "Choose the output",
            options: [{ label: "Short" }],
          },
        ],
      }}
    />
  );
}

function button(container: HTMLElement, label: string) {
  const found = [...container.querySelectorAll("button")].find(
    (candidate) =>
      candidate.textContent?.trim().replace(/^[1-9]/, "") === label,
  );
  if (!found) throw new Error(`Button ${label} is missing`);
  return found;
}

test("a routine card names its answerer and can close for a non-answering viewer", async () => {
  const web = await mountWeb(<Question />, {
    authenticated: true,
    dispatch: true,
    setup(backend) {
      backend.set(query, [
        { ...question, answerer: { name: "Baton holder", can_answer: false } },
      ]);
      backend.mutation(api.dispatch.dispatch, null);
    },
  });
  expect(web.container.textContent).toContain("Answers · Baton holder");
  expect(button(web.container, "Short").disabled).toBe(true);
  await act(async () => button(web.container, "Short").click());
  expect(web.backend.mutations).toHaveLength(0);
  await act(async () => web.backend.set(query, []));
  expect(web.container.textContent).toContain("Question closed");
  expect(web.container.querySelector("[data-cc-ask-settled]")).toBeTruthy();
});

test("a baton holder submits a routine question through its card ID without a send callback", async () => {
  const web = await mountWeb(<Question />, {
    authenticated: true,
    dispatch: true,
    setup(backend) {
      backend.set(query, [
        { ...question, answerer: { name: "Baton holder", can_answer: true } },
      ]);
      backend.mutation(api.dispatch.dispatch, null);
    },
  });
  expect(web.container.textContent).toContain("Answers · You");
  await act(async () => button(web.container, "Short").click());
  expect(web.backend.mutations).toHaveLength(1);
  expect(web.backend.mutations[0]?.args).toMatchObject({
    action: "answerApprovalCard",
    args: [
      questionCardId,
      { type: "answers", answers: { choice: ["Short"] } },
      false,
      pendingApprovalCardDigest(questionCardId),
    ],
  });
});

test.each(["classic", "modern"] as const)(
  "a read-only %s escalation card has no busy marker or shortcut hints",
  async (visualStyle) => {
    const web = await mountWeb(
      <ThemeContext.Provider
        value={{
          theme: "light",
          toggleTheme: () => {},
          visualStyle,
          setVisualStyle: () => {},
        }}
      >
        <Escalation />
      </ThemeContext.Provider>,
      {
        authenticated: true,
        dispatch: true,
        setup(backend) {
          backend.set(query, [
            {
              ...escalation,
              answerer: { name: "Session owner", can_answer: false },
            },
          ]);
          backend.mutation(api.dispatch.dispatch, null);
        },
      },
    );
    expect(web.container.textContent).toContain("Answers · Session owner");
    expect(web.container.textContent).not.toContain("...");
    expect(button(web.container, "Approve").disabled).toBe(true);
    expect(button(web.container, "Deny").disabled).toBe(true);
    expect(web.container.querySelectorAll("kbd")).toHaveLength(0);
    await act(async () => {
      for (const key of ["y", "n"]) {
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key, bubbles: true }),
        );
      }
    });
    expect(web.backend.mutations).toHaveLength(0);
    await act(async () =>
      web.backend.set(query, [
        {
          ...escalation,
          answerer: { name: "Session owner", can_answer: true },
        },
      ]),
    );
    expect(web.container.textContent).toContain("Answers · You");
    expect(
      [...web.container.querySelectorAll("kbd")]
        .map((k) => k.textContent)
        .sort(),
    ).toEqual(["1", "2", "N", "Y"]);
    await act(async () => button(web.container, "Approve").click());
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
  },
);

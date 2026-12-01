import { expect, test } from "bun:test";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import type { ReactElement } from "react";
import { mountWeb } from "../../../test-helpers/mountWeb";
import { pendingApprovalCard } from "../../../test-helpers/pending-approval-card";
import { ThemeContext } from "../../ThemeProvider";
import {
  AskUserQuestionBlock,
  PlanModeBlock,
} from "../blocks/interactive-blocks";

const noop = () => {};
type Style = "classic" | "modern";
const text = (element: Element | null | undefined) =>
  element?.textContent?.trim() ?? null;

const ask = {
  id: "choose-delivery-policy",
  name: "AskUserQuestion",
  input: JSON.stringify({
    questions: [
      {
        header: "410 Gone",
        question: "Should a 410 Gone count as a failed delivery?",
        options: [
          { label: "Log it once (Recommended)", description: "Never retry" },
          { label: "Retry like a 5xx", description: "Up to 5 attempts" },
        ],
      },
    ],
  }),
};

const conversationId = "a".repeat(32) as Id<"conversations">;
const cardId = "p".repeat(32) as Id<"pending_permissions">;
const card = pendingApprovalCard(conversationId, cardId);
const question = {
  ...card,
  kind: "question_routine" as const,
  tool_name: ask.name,
  tool_call_id: ask.id,
  question: {
    type: "input" as const,
    summary: "Choose the delivery policy",
    questions: [
      {
        id: "delivery",
        label: "Should a 410 Gone count as a failed delivery?",
      },
    ],
  },
};

function approvalMount(
  child: ReactElement,
  row: typeof question | typeof planCard,
  style: Style = "modern",
) {
  return mountWeb(
    <ThemeContext.Provider
      value={{
        theme: "light",
        toggleTheme: noop,
        visualStyle: style,
        setVisualStyle: noop,
      }}
    >
      {child}
    </ThemeContext.Provider>,
    {
      authenticated: true,
      setup(backend) {
        backend.set(api.permissions.getPendingPermissions, [row]);
      },
    },
  );
}

test("an open question is a card with the Needs you edge, the question at the reading size and Buttons", async () => {
  const web = await approvalMount(
    <AskUserQuestionBlock tool={ask} conversationId={conversationId} />,
    question,
  );
  try {
    const card = web.container.querySelector("[data-cc-ask]")!;
    expect(card.getAttribute("data-cc-ask")).toBe("needs_you");
    expect((card as HTMLElement).style.borderLeftColor).toBe(
      "var(--sol-class-yellow)",
    );
    expect(card.className).toContain("border-l-2");
    const question = card.querySelector("[data-cc-ask-question]")!;
    expect(text(question)).toBe(
      "Should a 410 Gone count as a failed delivery?",
    );
    expect(question.className).toContain("text-read");
    expect(question.className).toContain("font-semibold");
    const buttons = [...card.querySelectorAll("button.cc-btn")].map((b) => [
      text(b),
      b.className.includes("cc-btn-primary"),
      b.className.includes("modern:h-control-md"),
    ]);
    expect(buttons.slice(0, 2)).toEqual([
      ["Log it once", true, true],
      ["Retry like a 5xx", false, true],
    ]);
    expect(
      card.querySelector('input[aria-label="Answer in your own words"]'),
    ).not.toBeNull();
  } finally {
    await web.close();
  }
});

test("Classic presents the same answerable approval question", async () => {
  const web = await approvalMount(
    <AskUserQuestionBlock tool={ask} conversationId={conversationId} />,
    question,
    "classic",
  );
  try {
    const card = web.container.querySelector("[data-cc-ask]");
    expect(card?.getAttribute("data-cc-ask")).toBe("needs_you");
    const options = [
      ...card!.querySelectorAll<HTMLButtonElement>("button.cc-btn"),
    ];
    expect(
      options.slice(0, 2).map((button) => [text(button), button.disabled]),
    ).toEqual([
      ["Log it once", false],
      ["Retry like a 5xx", false],
    ]);
  } finally {
    await web.close();
  }
});

const exit = {
  id: "approve-provider-plan",
  name: "ExitPlanMode",
  input: JSON.stringify({ plan: "# Ship it\n\n1. Do it." }),
};
const planCard = {
  ...card,
  kind: "question_routine" as const,
  tool_name: exit.name,
  tool_call_id: exit.id,
  question: { type: "plan" as const, summary: "Plan" },
};

test("a plan waiting on approval shows its plan and the two provider decisions", async () => {
  const web = await approvalMount(
    <PlanModeBlock tool={exit} conversationId={conversationId} />,
    planCard,
  );
  try {
    const card = web.container.querySelector("[data-cc-plan-approval]")!;
    expect(text(card.querySelector("[data-cc-prose]"))).toContain("Ship it");
    expect(
      [...card.querySelectorAll<HTMLButtonElement>("button.cc-btn")].map(
        (b) => [text(b), b.disabled],
      ),
    ).toEqual([
      ["1Approve plan", false],
      ["2Reject plan", false],
    ]);
  } finally {
    await web.close();
  }
});

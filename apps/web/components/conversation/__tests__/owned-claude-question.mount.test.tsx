import { expect, test } from "bun:test";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { act } from "react";
import { mountWeb } from "../../../test-helpers/mountWeb";
import type { FencedPromptAddress } from "../../../store/fenced-prompt-answer";
import { AskUserQuestionBlock } from "../blocks/interactive-blocks";
import { useDecisionAnswer } from "../../../hooks/useDecisionAnswer";
import type { QueueItem } from "../../../lib/decisionQueue";
import { pending } from "../../../test-helpers/testConvex";

const conversationId = "a".repeat(32) as Id<"conversations">;
const leaseId = "b".repeat(32) as Id<"run_leases">;
const query = api.permissions.getFencedPromptFeed;
const promptFeed = (prompts: FencedPromptAddress[]) => ({
  prompts,
  turn: null,
});
const askItem: QueueItem = {
  key: "ask",
  source: "ask",
  conversationId,
  question: "",
  options: [],
  blocking: true,
  createdAt: 1,
};

function button(container: HTMLElement, label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === label,
  );
  if (!found) throw new Error(`Button ${label} is missing`);
  return found;
}

const claudeToolUseId = "toolu_owned_question";
const claudePromptId = "1:claude-sdk:request-7";

function claudeAddress(): FencedPromptAddress {
  return {
    _id: JSON.stringify([leaseId, "turn", claudePromptId]),
    conversation_id: conversationId,
    lease_id: leaseId,
    run: 1,
    turn_id: "turn",
    prompt_id: claudePromptId,
    kind: "question",
    tool_call_id: claudeToolUseId,
    questions: [
      { id: "0", is_secret: false },
      { id: "1", is_secret: false },
    ],
  };
}

const claudeQuestions = [
  { question: "Output?", options: [{ label: "Short" }, { label: "Full" }] },
  { question: "Tone?", options: [{ label: "Plain" }, { label: "Warm" }] },
];

test("an owned Claude transcript question answers its fenced address by tool call id", async () => {
  const old: string[] = [];
  const row = claudeAddress();
  const tool = {
    id: claudeToolUseId,
    name: "AskUserQuestion",
    input: JSON.stringify({ questions: claudeQuestions }),
  };
  const web = await mountWeb(
    <AskUserQuestionBlock
      tool={tool}
      conversationId={conversationId}
      onSendMessage={(payload) => old.push(payload)}
    />,
    {
      authenticated: true,
      dispatch: true,
      setup(backend, store) {
        store.syncTable("conversations", [
          { _id: conversationId, execution_protocol_state: "fenced" },
        ]);
        backend.set(query, promptFeed([row]));
        backend.mutation(api.dispatch.dispatch, null);
      },
    },
  );
  try {
    await act(async () => button(web.container, "Full").click());
    await act(async () => button(web.container, "Warm").click());
    await act(async () => button(web.container, "Submit answers 2/2").click());
    expect(old).toEqual([]);
    expect(web.backend.mutations).toHaveLength(1);
    expect(web.backend.mutations[0]?.args).toMatchObject({
      action: "answerFencedPrompt",
      args: [
        row._id,
        {
          prompt_id: claudePromptId,
          turn_id: "turn",
          answer: {
            answers: {
              "0": { answers: ["Full"] },
              "1": { answers: ["Warm"] },
            },
          },
        },
      ],
    });
    const settled = web.container.querySelector("[data-cc-ask-settled]");
    expect(settled?.textContent).toContain("Full");
    expect(settled?.textContent).toContain("Warm");
  } finally {
    await web.close();
  }
});

test("the decision queue never steers an owned Claude transcript question", async () => {
  function Probe() {
    const decision = useDecisionAnswer(askItem);
    return (
      <>
        <output
          data-option-count={decision.options.length}
          data-fenced={String(decision.isFencedQuestion)}
        />
        <button onClick={() => void decision.answer(0)}>Choose</button>
      </>
    );
  }
  const web = await mountWeb(<Probe />, {
    authenticated: true,
    dispatch: true,
    setup(backend, store) {
      store.syncTable("conversations", [
        { _id: conversationId, execution_protocol_state: "fenced" },
      ]);
      backend.set(query, pending);
      store.setMessages(conversationId, [
        {
          _id: "assistant",
          role: "assistant",
          timestamp: 1,
          tool_calls: [
            {
              id: claudeToolUseId,
              name: "AskUserQuestion",
              input: JSON.stringify({ questions: claudeQuestions }),
            },
          ],
        },
      ]);
      backend.mutation(api.dispatch.dispatch, null);
    },
  });
  try {
    const output = web.container.querySelector("output");
    expect(output?.dataset.fenced).toBe("true");
    expect(output?.dataset.optionCount).toBe("0");
    await act(async () => button(web.container, "Choose").click());
    expect(web.backend.mutations).toEqual([]);
  } finally {
    await web.close();
  }
});

function DecisionProbe({ text }: { text: string }) {
  const decision = useDecisionAnswer(askItem);
  return (
    <>
      <output
        data-option-count={decision.options.length}
        data-free-text={String(decision.canAnswerFreeText)}
      />
      <button onClick={() => void decision.answer(0)}>Choose</button>
      <button onClick={() => decision.answerFreeText(text)}>Type</button>
    </>
  );
}

const ownedQuestionMessage = {
  _id: "assistant",
  role: "assistant",
  timestamp: 1,
  tool_calls: [
    {
      id: claudeToolUseId,
      name: "AskUserQuestion",
      input: JSON.stringify({ questions: claudeQuestions }),
    },
  ],
};

test("an owned Claude question card never steers before the conversation metadata and prompt feed load", async () => {
  const old: string[] = [];
  const tool = {
    id: claudeToolUseId,
    name: "AskUserQuestion",
    input: JSON.stringify({ questions: claudeQuestions }),
  };
  const web = await mountWeb(
    <AskUserQuestionBlock
      tool={tool}
      conversationId={conversationId}
      onSendMessage={(payload) => old.push(payload)}
    />,
    {
      authenticated: true,
      dispatch: true,
      setup(backend) {
        backend.set(query, pending);
        backend.mutation(api.dispatch.dispatch, null);
      },
    },
  );
  try {
    for (const label of ["Full", "Warm", "Submit answers"]) {
      const found = [...web.container.querySelectorAll("button")].find(
        (candidate) => candidate.textContent?.trim().startsWith(label),
      );
      if (found) await act(async () => found.click());
    }
    expect(old).toEqual([]);
    expect(web.backend.mutations).toEqual([]);
  } finally {
    await web.close();
  }
});

test("the decision queue never steers an ask before the conversation metadata loads", async () => {
  const web = await mountWeb(<DecisionProbe text="Full and warm" />, {
    authenticated: true,
    dispatch: true,
    setup(backend, store) {
      backend.set(query, pending);
      store.setMessages(conversationId, [ownedQuestionMessage]);
      backend.mutation(api.dispatch.dispatch, null);
    },
  });
  try {
    const output = web.container.querySelector("output");
    expect(output?.dataset.optionCount).toBe("0");
    expect(output?.dataset.freeText).toBe("false");
    await act(async () => button(web.container, "Choose").click());
    await act(async () => button(web.container, "Type").click());
    expect(web.backend.mutations).toEqual([]);
  } finally {
    await web.close();
  }
});

test("the decision queue never steers free text into a fenced conversation without a parsed question", async () => {
  const web = await mountWeb(<DecisionProbe text="Full and warm" />, {
    authenticated: true,
    dispatch: true,
    setup(backend, store) {
      store.syncTable("conversations", [
        { _id: conversationId, execution_protocol_state: "fenced" },
      ]);
      backend.set(query, promptFeed([]));
      store.setMessages(conversationId, []);
      backend.mutation(api.dispatch.dispatch, null);
    },
  });
  try {
    expect(web.container.querySelector("output")?.dataset.freeText).toBe(
      "false",
    );
    await act(async () => button(web.container, "Type").click());
    expect(web.backend.mutations).toEqual([]);
  } finally {
    await web.close();
  }
});

test("the decision queue steers a legacy ask once the metadata and prompt feed load", async () => {
  const web = await mountWeb(<DecisionProbe text="Full and warm" />, {
    authenticated: true,
    dispatch: true,
    setup(backend, store) {
      store.syncTable("conversations", [
        { _id: conversationId, execution_protocol_state: null },
      ]);
      backend.set(query, promptFeed([]));
      store.setMessages(conversationId, [ownedQuestionMessage]);
      backend.mutation(api.dispatch.dispatch, null);
    },
  });
  try {
    expect(web.container.querySelector("output")?.dataset.freeText).toBe(
      "true",
    );
    await act(async () => button(web.container, "Type").click());
    expect(web.backend.mutations.length).toBeGreaterThan(0);
  } finally {
    await web.close();
  }
});

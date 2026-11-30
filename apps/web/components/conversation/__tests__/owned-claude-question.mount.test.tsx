import { expect, test } from "bun:test";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { act } from "react";
import { mountWeb } from "../../../test-helpers/mountWeb";
import type { FencedPromptAddress } from "../../../store/fenced-prompt-answer";
import {
  AskUserQuestionBlock,
  PlanModeBlock,
} from "../blocks/interactive-blocks";
import { TeamProposalContext } from "../../../hooks/useTeamProposals";
import { ThemeContext } from "../../ThemeProvider";
import { flushSyncPublishes } from "../../../store/syncTransaction";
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

const ownedTool = (id: string) => ({
  id,
  name: "AskUserQuestion",
  input: JSON.stringify({ questions: [claudeQuestions[0]] }),
});

function hasButton(container: HTMLElement, label: string) {
  return [...container.querySelectorAll("button")].some(
    (candidate) =>
      candidate.textContent?.trim() === label && !candidate.disabled,
  );
}

test("a conversation the metadata query loaded without a protocol state steers its legacy ask, and a seeded stub does not", async () => {
  const old: string[] = [];
  const web = await mountWeb(
    <AskUserQuestionBlock
      tool={ownedTool("toolu_legacy_loaded")}
      conversationId={conversationId}
      onSendMessage={(payload) => old.push(payload)}
    />,
    {
      authenticated: true,
      setup(backend, store) {
        store.syncTable("conversations", [{ _id: conversationId }]);
        backend.set(query, promptFeed([]));
      },
    },
  );
  try {
    expect(hasButton(web.container, "Full")).toBe(false);
    await act(async () => {
      web.store
        .getState()
        .syncRecord("conversations", conversationId, { access_level: "owner" });
      flushSyncPublishes();
    });
    await act(async () => button(web.container, "Full").click());
    expect(old.map((payload) => JSON.parse(payload))).toEqual([
      { __cc_poll: true, keys: ["2"], display: "Full" },
    ]);
  } finally {
    await web.close();
  }
});

test("an ask in a conversation without a server id treats its prompt feed as empty and steers", async () => {
  const old: string[] = [];
  const fixtureId = "fixture-conversation";
  const web = await mountWeb(
    <ThemeContext.Provider
      value={{
        theme: "light",
        toggleTheme: () => {},
        visualStyle: "modern",
        setVisualStyle: () => {},
      }}
    >
      <AskUserQuestionBlock
        tool={ownedTool("toolu_fixture")}
        conversationId={fixtureId}
        onSendMessage={(payload) => old.push(payload)}
      />
    </ThemeContext.Provider>,
    {
      authenticated: true,
      setup(_backend, store) {
        store.syncTable("conversations", [
          { _id: fixtureId, execution_protocol_state: null },
        ]);
      },
    },
  );
  try {
    await act(async () => button(web.container, "Full").click());
    expect(old).toHaveLength(1);
  } finally {
    await web.close();
  }
});

test("a prompt address for the tool call wins over steering in a conversation that reads as unfenced", async () => {
  const old: string[] = [];
  const row = {
    ...claudeAddress(),
    tool_call_id: "toolu_unfenced_address",
    questions: [{ id: "0", is_secret: false }],
  };
  const web = await mountWeb(
    <AskUserQuestionBlock
      tool={ownedTool("toolu_unfenced_address")}
      conversationId={conversationId}
      onSendMessage={(payload) => old.push(payload)}
    />,
    {
      authenticated: true,
      dispatch: true,
      setup(backend, store) {
        store.syncTable("conversations", [
          { _id: conversationId, execution_protocol_state: null },
        ]);
        backend.set(query, promptFeed([row]));
        backend.mutation(api.dispatch.dispatch, null);
      },
    },
  );
  try {
    await act(async () => flushSyncPublishes());
    await act(async () => button(web.container, "Full").click());
    expect(old).toEqual([]);
    expect(web.backend.mutations[0]?.args).toMatchObject({
      action: "answerFencedPrompt",
      args: [row._id, { answer: { answers: { "0": { answers: ["Full"] } } } }],
    });
  } finally {
    await web.close();
  }
});

test("the owner's card under a proposal role reads its conversation's prompt address", async () => {
  const old: string[] = [];
  const row = {
    ...claudeAddress(),
    tool_call_id: "toolu_owner_address",
    questions: [{ id: "0", is_secret: false }],
  };
  const web = await mountWeb(
    <TeamProposalContext.Provider
      value={{ conversationId, role: "owner", ownerName: "Owner" }}
    >
      <AskUserQuestionBlock
        tool={ownedTool("toolu_owner_address")}
        onSendMessage={(payload) => old.push(payload)}
      />
    </TeamProposalContext.Provider>,
    {
      authenticated: true,
      dispatch: true,
      setup(backend, store) {
        store.syncTable("conversations", [
          { _id: conversationId, execution_protocol_state: null },
        ]);
        backend.set(query, promptFeed([row]));
        backend.mutation(api.dispatch.dispatch, null);
      },
    },
  );
  try {
    await act(async () => flushSyncPublishes());
    await act(async () => button(web.container, "Full").click());
    expect(old).toEqual([]);
    expect(web.backend.mutations[0]?.args).toMatchObject({
      action: "answerFencedPrompt",
    });
  } finally {
    await web.close();
  }
});

function UnfencedAsk({
  toolId,
  role,
  send,
}: {
  toolId: string;
  role?: "owner";
  send: (payload: string) => void;
}) {
  const block = (
    <AskUserQuestionBlock
      tool={ownedTool(toolId)}
      conversationId={role ? undefined : conversationId}
      onSendMessage={send}
    />
  );
  return role ? (
    <TeamProposalContext.Provider
      value={{ conversationId, role, ownerName: "Owner" }}
    >
      {block}
    </TeamProposalContext.Provider>
  ) : (
    block
  );
}

const proposal = (toolId: string) => ({
  _id: `proposal-${toolId}`,
  conversation_id: conversationId,
  status: "pending",
  kind: "answer",
  tool_use_id: toolId,
  guest_name: "Teammate",
  author_user_id: "teammate",
  body: JSON.stringify({ __cc_poll: true, keys: ["2"], display: "Full" }),
  created_at: 1,
});

test.each([
  ["a pending prompt feed", undefined, "pending", "Full"],
  ["a pending prompt feed under the owner role", "owner", "pending", "Full"],
  ["a pending prompt feed from a proposal", "owner", "pending", "Send"],
  ["an unpublished prompt address", undefined, "address", "Full"],
  ["an unpublished prompt address under the owner", "owner", "address", "Full"],
  ["an unpublished prompt address from a proposal", "owner", "address", "Send"],
] as const)(
  "an ask in a conversation that reads as unfenced never steers during %s",
  async (_label, role, feed, click) => {
    const old: string[] = [];
    const toolId = `toolu_window_${role ?? "plain"}_${feed}_${click}`;
    const row = {
      ...claudeAddress(),
      tool_call_id: toolId,
      questions: [{ id: "0", is_secret: false }],
    };
    const web = await mountWeb(
      <UnfencedAsk
        toolId={toolId}
        role={role}
        send={(payload) => old.push(payload)}
      />,
      {
        authenticated: true,
        dispatch: true,
        setup(backend, store) {
          store.syncTable("conversations", [
            { _id: conversationId, execution_protocol_state: null },
          ]);
          store.syncTable("guestSuggestions", [proposal(toolId)]);
          backend.set(query, feed === "pending" ? pending : promptFeed([row]));
          backend.mutation(api.dispatch.dispatch, null);
        },
      },
    );
    try {
      const pressed = [...web.container.querySelectorAll("button")].find(
        (candidate) => candidate.textContent?.trim() === click,
      );
      if (pressed) await act(async () => pressed.click());
      expect(old).toEqual([]);
      expect(
        web.backend.mutations.filter(
          (call) =>
            (call.args as { action?: string }).action !== "answerFencedPrompt",
        ),
      ).toEqual([]);
    } finally {
      await web.close();
    }
  },
);

const planTool = {
  id: "toolu_owned_plan",
  name: "ExitPlanMode",
  input: JSON.stringify({ plan: "# Ship it\n\n1. Do it." }),
};

function planAddress(): FencedPromptAddress {
  return {
    _id: JSON.stringify([leaseId, "turn", "1:claude-sdk:request-9"]),
    conversation_id: conversationId,
    lease_id: leaseId,
    run: 1,
    turn_id: "turn",
    prompt_id: "1:claude-sdk:request-9",
    kind: "permission",
    tool_call_id: planTool.id,
    questions: [],
  };
}

const steerLabels = [
  "Start (clear context)",
  "Start (keep context)",
  "Start, clear context",
  "Start, keep context",
];

test.each([
  ["fenced", "approve", "allow"],
  ["fenced", "reject", "deny"],
] as const)(
  "a plan waiting in a %s conversation answers its permission prompt (%s)",
  async (state, label, behavior) => {
    const old: string[] = [];
    const row = planAddress();
    const web = await mountWeb(
      <PlanModeBlock
        tool={planTool}
        conversationId={conversationId}
        messageId="assistant"
        onSendMessage={(payload) => old.push(payload)}
      />,
      {
        authenticated: true,
        dispatch: true,
        setup(backend, store) {
          store.syncTable("conversations", [
            { _id: conversationId, execution_protocol_state: state },
          ]);
          backend.set(query, promptFeed([row]));
          backend.mutation(api.dispatch.dispatch, null);
        },
      },
    );
    try {
      for (const steer of steerLabels)
        expect(hasButton(web.container, steer)).toBe(false);
      const pressed = [...web.container.querySelectorAll("button")].find(
        (candidate) =>
          candidate.textContent?.trim().toLowerCase().startsWith(label),
      );
      expect(pressed).toBeDefined();
      await act(async () => pressed?.click());
      expect(old).toEqual([]);
      expect(web.backend.mutations[0]?.args).toMatchObject({
        action: "answerFencedPrompt",
        args: [row._id, { answer: { behavior } }],
      });
    } finally {
      await web.close();
    }
  },
);

test("a plan waiting before the conversation metadata loads offers no answer", async () => {
  const old: string[] = [];
  const web = await mountWeb(
    <PlanModeBlock
      tool={planTool}
      conversationId={conversationId}
      onSendMessage={(payload) => old.push(payload)}
    />,
    {
      authenticated: true,
      setup(backend) {
        backend.set(query, pending);
      },
    },
  );
  try {
    for (const label of [...steerLabels, "Approve", "Reject"])
      expect(hasButton(web.container, label)).toBe(false);
  } finally {
    await web.close();
  }
});

test.each([
  ["the prompt feed is pending", undefined],
  ["the feed holds its permission prompt", "address"],
] as const)(
  "a plan in a conversation that reads as unfenced never steers while %s",
  async (_label, feed) => {
    const old: string[] = [];
    const web = await mountWeb(
      <PlanModeBlock
        tool={planTool}
        conversationId={conversationId}
        onSendMessage={(payload) => old.push(payload)}
      />,
      {
        authenticated: true,
        dispatch: true,
        setup(backend, store) {
          store.syncTable("conversations", [
            {
              _id: conversationId,
              access_level: "owner",
              execution_protocol_state: null,
            },
          ]);
          backend.set(query, feed ? promptFeed([planAddress()]) : pending);
          backend.mutation(api.dispatch.dispatch, null);
        },
      },
    );
    try {
      for (const steer of steerLabels)
        expect(hasButton(web.container, steer)).toBe(false);
      expect(old).toEqual([]);
    } finally {
      await web.close();
    }
  },
);

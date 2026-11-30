import { expect, test } from "bun:test";
import type { AskAnswerRoute } from "@codecast/web/lib/ask-answer-route";
import type { FencedPromptAddress } from "@codecast/web/store/fenced-prompt-answer";
import { type MobileAskStore, pickMobileAsk } from "./ask-answer";

const address = {
  _id: "address",
  conversation_id: "conversation",
  lease_id: "lease",
  run: 1,
  turn_id: "turn",
  prompt_id: "1:claude-sdk:request-7",
  kind: "question",
  tool_call_id: "toolu_owned",
  questions: [{ id: "0", is_secret: false }],
} as FencedPromptAddress;

function recordingStore() {
  const steered: string[] = [];
  const answered: unknown[] = [];
  const store = {
    addOptimisticMessage: () => "client",
    sendMessageWhenReady: (_conversation: string, content: string) =>
      steered.push(content),
    answerFencedPrompt: (rowId: string, args: unknown) =>
      answered.push([rowId, args]),
  } satisfies MobileAskStore & Record<string, unknown>;
  return { store, steered, answered };
}

const pick = { conversationId: "conversation", pollKey: "2", label: "Full" };

test.each([
  ["is fenced and answerable", { kind: "fenced", address, answerable: true }],
  [
    "is fenced and not answerable",
    { kind: "fenced", address, answerable: false },
  ],
  ["is not known yet", { kind: "wait" }],
] as const)(
  "an ask whose route %s sends nothing from the phone",
  (_label, route: AskAnswerRoute) => {
    const { store, steered, answered } = recordingStore();
    expect(pickMobileAsk(store, route, pick)).toBe("refused");
    expect(steered).toEqual([]);
    expect(answered).toEqual([]);
  },
);

test("an ask in a conversation known to be unfenced steers its poll key", () => {
  const { store, steered, answered } = recordingStore();
  expect(pickMobileAsk(store, { kind: "steer" }, pick)).toBe("sent");
  expect(steered.map((content) => JSON.parse(content))).toEqual([
    { __cc_poll: true, keys: ["2"], display: "Full" },
  ]);
  expect(answered).toEqual([]);
});

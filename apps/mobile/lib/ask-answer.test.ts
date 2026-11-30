import { expect, test } from "bun:test";
import type { AskAnswerRoute } from "@codecast/web/lib/ask-answer-route";
import type { FencedPromptAddress } from "@codecast/web/store/fenced-prompt-answer";
import { type MobileAskStore, pickMobileAsk } from "./ask-answer";

const address: FencedPromptAddress = {
  _id: "address",
  conversation_id: "conversation",
  lease_id: "lease",
  run: 1,
  turn_id: "turn",
  prompt_id: "1:claude-sdk:request-7",
  kind: "question",
  tool_call_id: "toolu_owned",
  questions: [
    { id: "0", is_secret: false },
    { id: "1", is_secret: false },
  ],
} as FencedPromptAddress;

function recordingStore() {
  const steered: string[] = [];
  const answered: unknown[] = [];
  const store: MobileAskStore = {
    fencedPromptAddresses: { [address._id]: address },
    addOptimisticMessage: () => "client",
    sendMessageWhenReady: (_conversation, content) => steered.push(content),
    answerFencedPrompt: (rowId, args) => answered.push([rowId, args.answer]),
    acceptFencedPromptAnswer: () => {},
    refuseFencedPromptAnswer: () => {},
    reconcileFencedPromptAddresses: () => {},
  };
  return { store, steered, answered };
}

const pick = (picks: Record<number, string>) => ({
  conversationId: "conversation",
  questions: [{}, {}],
  picks,
  pollKey: "2",
  label: "Full",
});

const fenced: AskAnswerRoute = { kind: "fenced", address, answerable: true };

test("a fenced ask collects a pick for each question and answers its prompt address once", () => {
  const { store, steered, answered } = recordingStore();
  expect(pickMobileAsk(store, fenced, pick({ 0: "Full" }))).toBe("pending");
  expect(answered).toEqual([]);
  expect(pickMobileAsk(store, fenced, pick({ 0: "Full", 1: "Warm" }))).toBe(
    "sent",
  );
  expect(answered).toEqual([
    [
      "address",
      { answers: { "0": { answers: ["Full"] }, "1": { answers: ["Warm"] } } },
    ],
  ]);
  expect(steered).toEqual([]);
});

test.each([
  ["waits", { kind: "wait" }],
  ["is not answerable here", { kind: "fenced", address, answerable: false }],
] as const)("an ask whose route %s sends nothing", (_label, route) => {
  const { store, steered, answered } = recordingStore();
  expect(pickMobileAsk(store, route, pick({ 0: "Full", 1: "Warm" }))).toBe(
    "refused",
  );
  expect(steered).toEqual([]);
  expect(answered).toEqual([]);
});

test("a legacy ask steers its poll key", () => {
  const { store, steered } = recordingStore();
  expect(pickMobileAsk(store, { kind: "steer" }, pick({ 0: "Full" }))).toBe(
    "sent",
  );
  expect(steered.map((content) => JSON.parse(content))).toEqual([
    { __cc_poll: true, keys: ["2"], display: "Full" },
  ]);
});

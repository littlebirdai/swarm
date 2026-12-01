import { expect } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import {
  transitionAcpSession,
  type AcpReceiptPhase,
  type AcpSessionEvent,
  type AcpSessionPhase,
  type AcpSessionState,
} from "../src/acp-state-machine";

const phases = {
  O: "opening",
  I: "idle",
  S: "prompt_sending",
  A: "turn_active",
  X: "cancelling",
  C: "closing",
  D: "closed",
} as const satisfies Record<string, AcpSessionPhase>;

const events: readonly AcpSessionEvent<string, string>[] = [
  { type: "opened" },
  { type: "open_failed" },
  { type: "steer_requested", turn: "next", tracked: true },
  { type: "prompt_sent" },
  { type: "prompt_send_failed" },
  { type: "turn_confirmed", persisted: true },
  { type: "turn_finished", rejected: true },
  { type: "cancel_requested" },
  { type: "cancel_finished" },
  { type: "close_requested" },
  { type: "process_exited" },
  { type: "prompt_opened", id: "new", prompt: "new prompt" },
  { type: "prompt_answered", id: "existing" },
  { type: "prompt_cancelled", id: "existing" },
];

const rows = {
  O: "I C O O O O O O O C D O O O",
  I: "I I S I I I I I I C D I I I",
  S: "S S S A A A I X S C D S S S",
  A: "A A A A A A I X A C D A A A",
  X: "X X X X X X X X I C D X X X",
  C: "C C C C C C C C C C D C C C",
  D: "D D D D D D D D D D D D D D",
} as const satisfies Record<keyof typeof phases, string>;

for (const [key, row] of Object.entries(rows)) {
  const phase = phases[key as keyof typeof phases];
  const outcomes = row.split(" ");
  it.effect(`${phase} has one outcome for each event`, () =>
    Effect.sync(() => {
      expect(outcomes).toHaveLength(events.length);
    }),
  );
  events.forEach((event, index) => {
    it.effect(`${phase} × ${event.type}`, () =>
      Effect.sync(() => {
        const canHavePrompts =
          phase === "idle" ||
          phase === "turn_active" ||
          phase === "prompt_sending";
        const hasTurn =
          phase === "turn_active" ||
          phase === "prompt_sending" ||
          phase === "cancelling";
        const state: AcpSessionState<string, string> = {
          phase,
          turn: hasTurn ? "current" : undefined,
          receipt: hasTurn ? "reserved" : "untracked",
          prompts: new Map(
            canHavePrompts ? [["existing", "existing prompt"]] : [],
          ),
        };
        const expected = phases[outcomes[index] as keyof typeof phases];
        const next = transitionAcpSession(state, event);
        expect(next.phase).toBe(expected);
        if (phase === "prompt_sending" && event.type === "prompt_send_failed")
          expect(next.receipt).toBe("reserved");
        const began = phase === "idle" && event.type === "steer_requested";
        const ended =
          expected !== phase &&
          ["idle", "closing", "closed"].includes(expected);
        expect(next.turn).toBe(began ? "next" : ended ? undefined : state.turn);
        const keptPrompts =
          canHavePrompts && !ended && expected !== "cancelling";
        const keepsExisting =
          keptPrompts &&
          event.type !== "prompt_answered" &&
          event.type !== "prompt_cancelled";
        const addsPrompt = keptPrompts && event.type === "prompt_opened";
        const expectedPrompts: [string, string][] = [];
        if (keepsExisting)
          expectedPrompts.push(["existing", "existing prompt"]);
        if (addsPrompt) expectedPrompts.push(["new", "new prompt"]);
        expect([...next.prompts]).toEqual(expectedPrompts);
        expect(state.prompts.size).toBe(canHavePrompts ? 1 : 0);
      }),
    );
  });
}

const receiptCases = {
  untracked: ["untracked", "untracked", "untracked"],
  reserved: ["confirmed", "rejected", "in_doubt"],
  confirmed: ["confirmed", "confirmed", "confirmed"],
  rejected: ["rejected", "rejected", "rejected"],
  in_doubt: ["in_doubt", "in_doubt", "in_doubt"],
} as const satisfies Record<AcpReceiptPhase, readonly AcpReceiptPhase[]>;

const receiptEvents = [
  { type: "turn_confirmed", persisted: true },
  { type: "turn_finished", rejected: true },
  { type: "process_exited" },
] as const;

for (const [initial, expected] of Object.entries(receiptCases)) {
  receiptEvents.forEach((event, index) => {
    it.effect(`${initial} receipt × ${event.type}`, () =>
      Effect.sync(() => {
        const state: AcpSessionState<string, string> = {
          phase: "turn_active",
          turn: "current",
          receipt: initial as AcpReceiptPhase,
          prompts: new Map(),
        };
        expect(transitionAcpSession(state, event).receipt).toBe(
          expected[index],
        );
      }),
    );
  });
}

it.effect("a turn without a journal starts untracked", () =>
  Effect.sync(() => {
    const state = {
      phase: "idle",
      turn: undefined,
      receipt: "confirmed",
      prompts: new Map(),
    } as const;
    expect(
      transitionAcpSession(state, {
        type: "steer_requested",
        turn: "next",
        tracked: false,
      }).receipt,
    ).toBe("untracked");
  }),
);

it.effect(
  "missing answers and repeated requests leave the pending prompt unchanged",
  () =>
    Effect.sync(() => {
      const state = {
        phase: "turn_active",
        turn: "current",
        receipt: "reserved",
        prompts: new Map([["open", "original"]]),
      } as const;
      expect(
        transitionAcpSession(state, { type: "prompt_answered", id: "missing" }),
      ).toBe(state);
      expect(
        transitionAcpSession(state, {
          type: "prompt_opened",
          id: "open",
          prompt: "replacement",
        }),
      ).toBe(state);
    }),
);

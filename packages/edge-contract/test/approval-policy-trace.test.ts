import { expect, test } from "bun:test";
import { parseCommandsNextResponse } from "@codecast/edge-contract";

const promptAnswer = (answer: unknown) =>
  parseCommandsNextResponse({
    v: 1,
    status: "command",
    command_id: "command-1",
    name: "prompt_answer",
    claim: { session: "session-1", run: 1, fencing_token: "token-1" },
    expected: { kind: "prompt", run: 1, prompt_id: "prompt-1" },
    args: { by: { kind: "agent", id: "system:policy_changed" }, answer },
  });

const answers = [
  ["AN1", { type: "allow" }],
  ["AN2", { type: "deny", message: "Please skip this step." }],
  ["AN3", { type: "answers", answers: { project: ["Documentation"] } }],
  ["AN4", { type: "option", option_id: "project#0" }],
  [
    "AN5",
    { type: "elicitation", action: "accept", content: { checked: true } },
  ],
  ["AN6", { type: "cancel" }],
] as const;

for (const [id, answer] of answers) {
  test(`AW1: ${id} parses on the wire`, () => {
    expect(promptAnswer(answer).ok).toBe(true);
  });
}

test("AW1 rejects invalid tagged answers", () => {
  expect(promptAnswer({ type: "cancel", option_id: "x" }).ok).toBe(false);
  expect(promptAnswer({ type: "answers", answers: { id: "x" } }).ok).toBe(
    false,
  );
});

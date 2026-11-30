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

test("before: a bare option selection and a system actor parse, and an option with a type field does not", () => {
  expect(promptAnswer({ option_id: "allow-once" }).ok).toBe(true);
  expect(promptAnswer({ type: "allow" }).ok).toBe(true);
  expect(promptAnswer({ type: "option", option_id: "allow-once" }).ok).toBe(
    false,
  );
});

test.failing("after: every card answer shape parses on the wire", () => {
  expect(promptAnswer({ type: "option", option_id: "allow-once" }).ok).toBe(
    true,
  );
});

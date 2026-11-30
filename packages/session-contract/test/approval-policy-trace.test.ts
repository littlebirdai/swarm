import { expect, test } from "bun:test";
import { applyFacts, ended, event, running } from "./fixtures";

const afterTurn = applyFacts(running, ended);
const subAgentPrompt = (turn: string | null) =>
  event(5, turn, {
    kind: "prompt.opened",
    body: { prompt_id: "sub-agent-approval", kind: "permission" },
  });

test("before: a prompt that arrives after the turn ended, with no turn or the ended turn, opens nothing", () => {
  expect(applyFacts(afterTurn, subAgentPrompt(null))).toEqual(afterTurn);
  expect(applyFacts(afterTurn, subAgentPrompt("turn-1"))).toEqual(afterTurn);
});

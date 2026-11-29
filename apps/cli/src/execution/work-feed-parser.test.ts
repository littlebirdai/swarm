import { expect, test } from "bun:test";
import { parseWork } from "./work-feed-parser.js";

const item = {
  conversationId: "conversation-1",
  currentEpoch: 3,
  bindings: [],
};

test("a work item that names the move waiting for this source carries it", () => {
  expect(
    parseWork([{ ...item, moveSource: { moveId: "move-1", epoch: 3 } }]),
  ).toEqual([{ ...item, moveSource: { moveId: "move-1", epoch: 3 } }]);
  expect(parseWork([item])).toEqual([item]);
});

test("a malformed move source refuses the whole feed", () => {
  for (const moveSource of [
    "move-1",
    { epoch: 3 },
    { moveId: "", epoch: 3 },
    { moveId: "move-1" },
    { moveId: "move-1", epoch: 1.5 },
  ])
    expect(() => parseWork([{ ...item, moveSource }])).toThrow();
});

import { expect, test } from "bun:test";
import { planInjection } from "./claudeWrapper.js";

test.each([
  "hello there",
  JSON.stringify({ text: "ordinary JSON" }),
  JSON.stringify({ __cc_poll: true, keys: ["2"], text: "typed value" }),
])("M1 sends %s as one ordinary message", (content) => {
  expect(planInjection(content).filter(({ op }) => op !== "sleep")).toEqual([
    { op: "key", key: "Escape" },
    { op: "key", key: "C-u" },
    { op: "paste", text: content },
    { op: "key", key: "Enter" },
  ]);
});

import { expect, test } from "bun:test";
import {
  handoffOfferWindowOwns,
  type HandoffOfferWindowFacts,
} from "../handoff-offer-window";

const base: HandoffOfferWindowFacts = {
  focused: false,
  appFocused: false,
  syncHost: false,
};
const owners = (
  windows: Partial<HandoffOfferWindowFacts>[],
  shared: Partial<HandoffOfferWindowFacts> = {},
) =>
  windows
    .map((w) => handoffOfferWindowOwns({ ...base, ...shared, ...w }))
    .map((owns, index) => (owns ? index : -1))
    .filter((index) => index >= 0);

test("the focused follower offers the handoff, and the unfocused host does not", () => {
  expect(
    owners([{ syncHost: true }, { focused: true }], { appFocused: true }),
  ).toEqual([1]);
});

test("with no window focused, only the sync host offers the handoff", () => {
  expect(owners([{ syncHost: true }, {}, {}])).toEqual([0]);
});

test("a focused host offers the handoff", () => {
  expect(owners([{ syncHost: true, focused: true }, {}])).toEqual([0]);
});

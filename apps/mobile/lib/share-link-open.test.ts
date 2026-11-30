import { expect, test } from "bun:test";
import { shareRedemption } from "./share-link-open";

test("a signed-in viewer redeems a session link on open", () => {
  expect(
    shareRedemption({
      kind: "conversation",
      token: "link",
      conversationId: "c1",
      signedIn: true,
    }),
  ).toBe("link");
});

test("a message link redeems nothing: its token is not the session link", () => {
  expect(
    shareRedemption({
      kind: "message",
      token: "message-link",
      conversationId: "c1",
      signedIn: true,
    }),
  ).toBeNull();
});

test("nothing is redeemed signed out, for a dead link, or for a doc link", () => {
  for (const input of [
    {
      kind: "conversation",
      token: "link",
      conversationId: "c1",
      signedIn: false,
    },
    {
      kind: "conversation",
      token: "link",
      conversationId: undefined,
      signedIn: true,
    },
    {
      kind: "doc",
      token: "doc-link",
      conversationId: undefined,
      signedIn: true,
    },
  ] as const)
    expect(shareRedemption(input)).toBeNull();
});

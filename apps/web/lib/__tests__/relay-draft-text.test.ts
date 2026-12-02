import { expect, test } from "bun:test";
import {
  parseRelayClientFrame,
  parseRelayServerFrame,
} from "@codecast/relay-contract";
import { relayDraftText } from "../relay-draft-text";

const hub = { kind: "session", id: `viewer:${"c".repeat(32)}` } as const;

test.each([
  ["quotes", '"'.repeat(5000)],
  ["newlines", "a\n".repeat(3000)],
  ["control characters", "a\u0001".repeat(2000)],
  ["emoji", "🦉".repeat(1500)],
])("a draft full of %s fits a client and a relayed frame", (_, draft) => {
  const text = relayDraftText(draft);
  if (!text) throw new Error("expected a preview");
  const client = { v: 1, hub, type: "draft_preview", preview: { text } };
  expect(parseRelayClientFrame(JSON.stringify(client)).ok).toBe(true);
  const relayed = {
    ...client,
    user_id: "u".repeat(32),
    connection_id: "k".repeat(36),
    seq: Number.MAX_SAFE_INTEGER,
    ttl_ms: 15_000,
  };
  expect(parseRelayServerFrame(JSON.stringify(relayed)).ok).toBe(true);
});

import { expect, test } from "bun:test";
import { Outbox } from "../src/outbox";
import { makePublication, type Publication } from "../src/signals";

const hub = { kind: "session", id: "viewer:conv-1" } as const;

function publication(frame: Publication["frame"]): Publication {
  return makePublication(frame, () => 15_000);
}

const base = {
  v: 1,
  hub,
  user_id: "owner",
  connection_id: "conn-1",
  ttl_ms: 15_000,
} as const;

test("queued draft claims to different authors all survive backpressure", () => {
  const outbox = new Outbox(16);
  for (const [seq, author] of [
    [1, "ann"],
    [2, "bob"],
    [3, "cat"],
  ] as const)
    outbox.signal(
      publication({
        ...base,
        seq,
        type: "draft_claim",
        claim: { user_id: author, text: "ship", how: "joint" },
      }),
      () => 15_000,
    );
  expect(outbox.size()).toBe(3);
});

test("queued draft previews from one connection keep only the newest", () => {
  const outbox = new Outbox(16);
  for (const seq of [1, 2, 3])
    outbox.signal(
      publication({
        ...base,
        seq,
        type: "draft_preview",
        preview: { text: `draft ${seq}` },
      }),
      () => 15_000,
    );
  expect(outbox.size()).toBe(1);
});

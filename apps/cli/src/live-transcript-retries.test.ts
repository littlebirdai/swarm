import { expect, test } from "bun:test";
import { LiveTranscriptRetries } from "./live-transcript-retries.js";
import { pollUntil } from "./test-helpers/pollUntil.js";

const retained = {
  accepted: false,
  authExpired: false,
  conversationNotFound: false,
  retryFromSource: true,
};
const queued = { ...retained, retryFromSource: false };

test("live retries replace turn snapshots in place and keep later batches in order", async () => {
  const delivered: string[] = [];
  const retries = new LiveTranscriptRetries(() => {});
  let available = false;
  const batch = (name: string, turn?: string) => ({
    conversation: "one",
    turn,
    count: 1,
    bytes: 100,
    send: async () => {
      if (!available) return retained;
      delivered.push(name);
      return queued;
    },
  });
  await retries.send(batch("old", "turn"));
  await retries.send(batch("delivered user turn"));
  await retries.send(batch("new", "turn"));
  expect(delivered).toEqual([]);
  available = true;
  retries.retry();
  await pollUntil(
    () => delivered.length === 2,
    "live batches moved to the durable queue",
  );
  retries.retry();
  await retries.send(batch("next turn"));
  expect(delivered).toEqual(["new", "delivered user turn", "next turn"]);
  retries.close();
});

test("live retry eviction and shutdown log the affected batch", async () => {
  const log: string[] = [];
  const retries = new LiveTranscriptRetries((line) => log.push(line));
  const batch = {
    conversation: "one",
    count: 3,
    bytes: 100,
    send: async () => retained,
  };
  await retries.send(batch);
  await retries.send({
    ...batch,
    conversation: "too large",
    bytes: 17 * 1024 * 1024,
  });
  retries.close();
  expect(log).toEqual([
    "Live sync dropped 3 messages for too large",
    "Live sync dropped 3 messages for one",
  ]);
});

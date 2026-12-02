import { afterEach, expect, jest, test } from "bun:test";
import type { ReplicationMessage } from "@platform/engine";
import {
  scopedFollowerChannel,
  scopedHostChannel,
} from "../desktop-panel-transport";
import { useInboxStore } from "../inboxStore";
import { replicationTransport } from "../storage-transport";
import {
  replicationFollowerFor,
  replicationHostFor,
} from "../sync-replication";

const cleanups: Array<() => void> = [];
afterEach(() => {
  jest.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  useInboxStore.setState(useInboxStore.getInitialState(), true);
});

const delivered = async () => {
  for (let i = 0; i < 20; i++)
    await new Promise<void>((resolve) => setImmediate(resolve));
};

function throttledHost(name: string) {
  const base = replicationTransport(name, "host");
  const scoped = scopedHostChannel(name, "host", base.channel);
  const realInterval = globalThis.setInterval;
  globalThis.setInterval = (() => 0) as unknown as typeof setInterval;
  try {
    scoped.activate();
  } finally {
    globalThis.setInterval = realInterval;
  }
  const host = replicationHostFor("host", scoped.channel, () => ({
    sessions: { s1: { _id: "s1", title: "Hosted", updated_at: 1 } },
  }));
  cleanups.push(() => {
    host.stop();
    scoped.close();
    base.close();
  });
  return host;
}

test("a follower stays on a host whose heartbeat timer is throttled but still answers", async () => {
  const name = `liveness-${crypto.randomUUID()}`;
  const host = throttledHost(name);
  let legacyOpened = 0;
  const transport = scopedFollowerChannel(
    name,
    "follower",
    () => ["sessions"],
    () => {
      legacyOpened++;
      return replicationTransport(name, "follower");
    },
  );
  const states: boolean[] = [];
  const follower = replicationFollowerFor(
    "follower",
    transport.channel,
    (synced) => states.push(synced),
    undefined,
    ["sessions"],
  );
  cleanups.push(() => {
    follower.stop();
    transport.close();
  });
  for (let i = 0; i < 200 && !follower.synced(); i++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  expect(follower.synced()).toBe(true);

  jest.useFakeTimers();
  host.publish([
    { key: "sessions", upserts: [{ _id: "s0", title: "Arm", updated_at: 1 }] },
  ]);
  await delivered();
  for (let elapsed = 0; elapsed < 60_000; elapsed += 500) {
    jest.advanceTimersByTime(500);
    await delivered();
  }
  jest.useRealTimers();

  expect(follower.synced()).toBe(true);
  expect(states).toEqual([true]);
  expect(legacyOpened).toBe(0);
  host.publish([
    {
      key: "sessions",
      upserts: [{ _id: "s2", title: "Still live", updated_at: 2 }],
    },
  ]);
  for (let i = 0; i < 200 && !useInboxStore.getState().sessions.s2; i++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  expect(useInboxStore.getState().sessions.s2?.title).toBe("Still live");
});

test("a shared-channel hello from a registered peer is answered, never dropped", async () => {
  const name = `legacy-hello-${crypto.randomUUID()}`;
  throttledHost(name);
  const transport = scopedFollowerChannel(
    name,
    "follower",
    () => ["sessions"],
    () => replicationTransport(name, "follower"),
  );
  const follower = replicationFollowerFor(
    "follower",
    transport.channel,
    () => {},
    undefined,
    ["sessions"],
  );
  for (let i = 0; i < 200 && !follower.synced(); i++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  follower.stop();

  const shared = replicationTransport(name, "follower");
  cleanups.push(() => {
    transport.close();
    shared.close();
  });
  const answers: ReplicationMessage[] = [];
  shared.channel.onMessage((message) => answers.push(message));
  shared.channel.post({
    type: "hello",
    from: "follower",
    snapshotRequest: "follower:fallback",
  });
  for (let i = 0; i < 200 && !answers.some(isAnswer); i++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  expect(answers.some(isAnswer)).toBe(true);
});

function isAnswer(message: ReplicationMessage) {
  return (
    message.type === "snapshotChunk" &&
    message.request === "follower:fallback" &&
    message.done
  );
}

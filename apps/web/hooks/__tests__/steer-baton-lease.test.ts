import { api } from "@codecast/convex/convex/_generated/api";
import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { noteInputForTests } from "../../lib/inputQuiet";
import { fakeLockManager } from "../../test-helpers/fake-lock-manager";
import { replaceGlobals } from "../../test-helpers/globals";
import { testConvex } from "../../test-helpers/testConvex";
import {
  BATON_ACTIVE_WITHIN_MS,
  BATON_RELEASE_WAIT_MS,
  BATON_RENEW_EVERY_MS,
  holdSteerBaton,
} from "../use-steer-baton-lease";

const CONVERSATION = "c".repeat(32);

let restore: () => void;
let window: EventTarget;
let navigator: { onLine: boolean; locks?: ReturnType<typeof fakeLockManager> };
let document: { visibilityState: string; hasFocus: () => boolean };
let focused: boolean;

beforeEach(() => {
  jest.useFakeTimers();
  window = new EventTarget();
  navigator = { onLine: true };
  focused = true;
  document = { visibilityState: "visible", hasFocus: () => focused };
  restore = replaceGlobals({ window, navigator, document });
});
afterEach(async () => {
  restore();
  jest.useRealTimers();
  await Promise.all(backends.map((backend) => backend.client.close()));
  backends = [];
});

type Reply = Promise<{ status: string; remainingMs?: number }>;

let backends: ReturnType<typeof testConvex>[] = [];

function leaseBackend(
  renew: () => Reply = async () => held,
  release: () => Reply = async () => ({ status: "released" }),
) {
  const backend = testConvex();
  backend.mutation(api.steerBaton.renew, renew);
  backend.mutation(api.steerBaton.release, release);
  backends.push(backend);
  return {
    client: backend.client,
    calls: backend.mutations,
    names: () =>
      backend.mutations.map((call) => call.name.replace("steerBaton:", "")),
  };
}

const held = { status: "held", remainingMs: 30_000 };
const flush = () => Promise.resolve();
const settle = async () => {
  for (let turn = 0; turn < 40; turn += 1) await flush();
};

test("the holder renews on a timer while they keep driving, and stops renewing when idle", async () => {
  const convex = leaseBackend();
  const release = holdSteerBaton(convex.client, CONVERSATION, 7);
  noteInputForTests();
  jest.advanceTimersByTime(BATON_RENEW_EVERY_MS);
  await settle();
  expect(convex.names()).toEqual(["renew"]);
  expect(convex.calls[0]!.args).toEqual({
    conversation_id: CONVERSATION,
    token: 7,
  });
  jest.advanceTimersByTime(BATON_ACTIVE_WITHIN_MS);
  await settle();
  const whileActive = convex.calls.length;
  jest.advanceTimersByTime(BATON_RENEW_EVERY_MS * 3);
  await settle();
  expect(convex.calls).toHaveLength(whileActive);
  release();
});

test("closing the composer releases the baton once", async () => {
  const convex = leaseBackend();
  const release = holdSteerBaton(convex.client, CONVERSATION, 7);
  release();
  release();
  await settle();
  expect(convex.names()).toEqual(["release"]);
  noteInputForTests();
  jest.advanceTimersByTime(BATON_RENEW_EVERY_MS * 2);
  await settle();
  expect(convex.names()).toEqual(["release"]);
});

test("closing the page releases the baton, and the later cleanup sends nothing more", async () => {
  const convex = leaseBackend();
  const release = holdSteerBaton(convex.client, CONVERSATION, 7);
  window.dispatchEvent(new Event("pagehide"));
  await settle();
  expect(convex.names()).toEqual(["release"]);
  release();
  await settle();
  expect(convex.names()).toEqual(["release"]);
});

test("a lost connection sends nothing, so the lease ends by its own expiry", async () => {
  const convex = leaseBackend();
  const release = holdSteerBaton(convex.client, CONVERSATION, 7);
  navigator.onLine = false;
  noteInputForTests();
  jest.advanceTimersByTime(BATON_RENEW_EVERY_MS * 2);
  await settle();
  release();
  await settle();
  expect(convex.calls).toEqual([]);
});

test("a refused renewal stops the timer", async () => {
  const convex = leaseBackend(async () => ({ status: "stale" }));
  const release = holdSteerBaton(convex.client, CONVERSATION, 7);
  noteInputForTests();
  jest.advanceTimersByTime(BATON_RENEW_EVERY_MS);
  await settle();
  await settle();
  noteInputForTests();
  jest.advanceTimersByTime(BATON_RENEW_EVERY_MS * 3);
  await settle();
  expect(convex.names()).toEqual(["renew"]);
  release();
  await settle();
  expect(convex.names()).toEqual(["renew"]);
});

test("with the session open in two windows, closing one keeps the baton and closing the last releases it", async () => {
  navigator.locks = fakeLockManager();
  const convex = leaseBackend();
  const first = holdSteerBaton(convex.client, CONVERSATION, 7);
  const second = holdSteerBaton(convex.client, CONVERSATION, 7);
  first();
  await settle();
  expect(convex.names()).toEqual([]);
  second();
  await settle();
  expect(convex.names()).toEqual(["release"]);
});

test("a window that holds another token does not keep this baton", async () => {
  navigator.locks = fakeLockManager();
  const convex = leaseBackend();
  const other = holdSteerBaton(convex.client, CONVERSATION, 8);
  holdSteerBaton(convex.client, CONVERSATION, 7)();
  await settle();
  expect(convex.calls).toEqual([
    {
      name: "steerBaton:release",
      args: { conversation_id: CONVERSATION, token: 7 },
    },
  ]);
  other();
});

test("only a visible, focused window renews", async () => {
  const convex = leaseBackend();
  const release = holdSteerBaton(convex.client, CONVERSATION, 7);
  noteInputForTests();
  focused = false;
  jest.advanceTimersByTime(BATON_RENEW_EVERY_MS);
  focused = true;
  document.visibilityState = "hidden";
  jest.advanceTimersByTime(BATON_RENEW_EVERY_MS);
  await settle();
  expect(convex.calls).toEqual([]);
  document.visibilityState = "visible";
  jest.advanceTimersByTime(BATON_RENEW_EVERY_MS);
  await settle();
  expect(convex.names()).toEqual(["renew"]);
  release();
});

test("a slow renewal reply that arrives after the release restarts nothing", async () => {
  let answer: (value: {
    status: string;
    remainingMs?: number;
  }) => void = () => {};
  const convex = leaseBackend(
    () => new Promise((resolve) => (answer = resolve)),
  );
  const release = holdSteerBaton(convex.client, CONVERSATION, 7);
  noteInputForTests();
  jest.advanceTimersByTime(BATON_RENEW_EVERY_MS);
  release();
  await settle();
  expect(convex.names()).toEqual(["renew", "release"]);
  answer({ status: "held", remainingMs: 30_000 });
  await settle();
  noteInputForTests();
  jest.advanceTimersByTime(BATON_RENEW_EVERY_MS * 3);
  window.dispatchEvent(new Event("pagehide"));
  await settle();
  expect(convex.names()).toEqual(["renew", "release"]);
});

test("a lock granted after the release still lets go, and the next token keeps its own hold", async () => {
  const locks = fakeLockManager({ grantLater: true });
  navigator.locks = locks;
  const convex = leaseBackend();
  holdSteerBaton(convex.client, CONVERSATION, 7)();
  const next = holdSteerBaton(convex.client, CONVERSATION, 8);
  await settle();
  expect(convex.calls).toEqual([]);
  locks.grant();
  await settle();
  expect(convex.calls.map((call) => call.args)).toEqual([
    { conversation_id: CONVERSATION, token: 7 },
  ]);
  next();
  await settle();
  expect(convex.calls.map((call) => call.args)).toEqual([
    { conversation_id: CONVERSATION, token: 7 },
    { conversation_id: CONVERSATION, token: 8 },
  ]);
});

test("two windows that close together send one release", async () => {
  const locks = fakeLockManager({ settleLater: true });
  navigator.locks = locks;
  let answer: (value: { status: string }) => void = () => {};
  const convex = leaseBackend(
    async () => held,
    () => new Promise((resolve) => (answer = resolve)),
  );
  const first = holdSteerBaton(convex.client, CONVERSATION, 7);
  const second = holdSteerBaton(convex.client, CONVERSATION, 7);
  first();
  second();
  await settle();
  locks.settleNext();
  await settle();
  expect(convex.names()).toEqual(["release"]);
  locks.settleNext();
  await settle();
  answer({ status: "released" });
  await settle();
  expect(convex.names()).toEqual(["release"]);
});

test("a release that never answers holds the other windows back only for a bounded time", async () => {
  navigator.locks = fakeLockManager();
  const convex = leaseBackend(
    async () => held,
    () => new Promise(() => {}),
  );
  holdSteerBaton(convex.client, CONVERSATION, 7)();
  await settle();
  holdSteerBaton(convex.client, CONVERSATION, 7)();
  await settle();
  expect(convex.names()).toEqual(["release"]);
  jest.advanceTimersByTime(BATON_RELEASE_WAIT_MS);
  await settle();
  holdSteerBaton(convex.client, CONVERSATION, 7)();
  await settle();
  expect(convex.names()).toEqual(["release", "release"]);
});

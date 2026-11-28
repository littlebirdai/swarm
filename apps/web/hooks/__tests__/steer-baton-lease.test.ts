import { getFunctionName } from "convex/server";
import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { noteInputForTests } from "../../lib/inputQuiet";
import { replaceGlobals } from "../../test-helpers/globals";
import {
  BATON_ACTIVE_WITHIN_MS,
  BATON_RENEW_EVERY_MS,
  holdSteerBaton,
} from "../use-steer-baton-lease";

const CONVERSATION = "c".repeat(32);

let restore: () => void;
let window: EventTarget;
let navigator: { onLine: boolean };

beforeEach(() => {
  jest.useFakeTimers();
  window = new EventTarget();
  navigator = { onLine: true };
  restore = replaceGlobals({ window, navigator });
});
afterEach(() => {
  restore();
  jest.useRealTimers();
});

function fakeConvex(reply: unknown = { status: "held", remainingMs: 30_000 }) {
  const calls: Array<{ name: string; args: unknown }> = [];
  return {
    calls,
    names: () => calls.map((call) => call.name),
    async mutation(reference: unknown, args: unknown) {
      calls.push({
        name: getFunctionName(reference as never).replace("steerBaton:", ""),
        args,
      });
      return reply;
    },
  };
}

const flush = () => Promise.resolve();

test("the holder renews on a timer while they keep driving, and stops renewing when idle", async () => {
  const convex = fakeConvex();
  const release = holdSteerBaton(convex, CONVERSATION, 7);
  noteInputForTests();
  jest.advanceTimersByTime(BATON_RENEW_EVERY_MS);
  await flush();
  expect(convex.names()).toEqual(["renew"]);
  expect(convex.calls[0]!.args).toEqual({
    conversation_id: CONVERSATION,
    token: 7,
  });
  jest.advanceTimersByTime(BATON_ACTIVE_WITHIN_MS);
  await flush();
  const whileActive = convex.calls.length;
  jest.advanceTimersByTime(BATON_RENEW_EVERY_MS * 3);
  await flush();
  expect(convex.calls).toHaveLength(whileActive);
  release();
});

test("closing the composer releases the baton once", async () => {
  const convex = fakeConvex();
  const release = holdSteerBaton(convex, CONVERSATION, 7);
  release();
  release();
  await flush();
  expect(convex.names()).toEqual(["release"]);
  noteInputForTests();
  jest.advanceTimersByTime(BATON_RENEW_EVERY_MS * 2);
  await flush();
  expect(convex.names()).toEqual(["release"]);
});

test("closing the page releases the baton, and the later cleanup sends nothing more", async () => {
  const convex = fakeConvex();
  const release = holdSteerBaton(convex, CONVERSATION, 7);
  window.dispatchEvent(new Event("pagehide"));
  await flush();
  expect(convex.names()).toEqual(["release"]);
  release();
  await flush();
  expect(convex.names()).toEqual(["release"]);
});

test("a lost connection sends nothing, so the lease ends by its own expiry", async () => {
  const convex = fakeConvex();
  const release = holdSteerBaton(convex, CONVERSATION, 7);
  navigator.onLine = false;
  noteInputForTests();
  jest.advanceTimersByTime(BATON_RENEW_EVERY_MS * 2);
  await flush();
  release();
  await flush();
  expect(convex.calls).toEqual([]);
});

test("a refused renewal stops the timer", async () => {
  const convex = fakeConvex({ status: "stale" });
  const release = holdSteerBaton(convex, CONVERSATION, 7);
  noteInputForTests();
  jest.advanceTimersByTime(BATON_RENEW_EVERY_MS);
  await flush();
  await flush();
  noteInputForTests();
  jest.advanceTimersByTime(BATON_RENEW_EVERY_MS * 3);
  await flush();
  expect(convex.names()).toEqual(["renew"]);
  release();
  await flush();
  expect(convex.names()).toEqual(["renew"]);
});

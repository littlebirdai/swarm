import { getFunctionName } from "convex/server";
import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { noteInputForTests } from "../../lib/inputQuiet";
import { fakeLockManager } from "../../test-helpers/fake-lock-manager";
import { replaceGlobals } from "../../test-helpers/globals";
import {
  BATON_ACTIVE_WITHIN_MS,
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
afterEach(() => {
  restore();
  jest.useRealTimers();
});

function fakeConvex(
  reply: unknown | ((name: string) => Promise<unknown>) = {
    status: "held",
    remainingMs: 30_000,
  },
) {
  const calls: Array<{ name: string; args: unknown }> = [];
  return {
    calls,
    names: () => calls.map((call) => call.name),
    async mutation(reference: unknown, args: unknown) {
      const name = getFunctionName(reference as never).replace(
        "steerBaton:",
        "",
      );
      calls.push({ name, args });
      return typeof reply === "function" ? reply(name) : reply;
    },
  };
}

const flush = () => Promise.resolve();
const settle = async () => {
  for (let turn = 0; turn < 10; turn += 1) await flush();
};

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

test("with the session open in two windows, closing one keeps the baton and closing the last releases it", async () => {
  navigator.locks = fakeLockManager();
  const convex = fakeConvex();
  const first = holdSteerBaton(convex, CONVERSATION, 7);
  const second = holdSteerBaton(convex, CONVERSATION, 7);
  first();
  await settle();
  expect(convex.names()).toEqual([]);
  second();
  await settle();
  expect(convex.names()).toEqual(["release"]);
});

test("a window that holds another token does not keep this baton", async () => {
  navigator.locks = fakeLockManager();
  const convex = fakeConvex();
  const other = holdSteerBaton(convex, CONVERSATION, 8);
  holdSteerBaton(convex, CONVERSATION, 7)();
  await settle();
  expect(convex.calls).toEqual([
    { name: "release", args: { conversation_id: CONVERSATION, token: 7 } },
  ]);
  other();
});

test("only a visible, focused window renews", async () => {
  const convex = fakeConvex();
  const release = holdSteerBaton(convex, CONVERSATION, 7);
  noteInputForTests();
  focused = false;
  jest.advanceTimersByTime(BATON_RENEW_EVERY_MS);
  focused = true;
  document.visibilityState = "hidden";
  jest.advanceTimersByTime(BATON_RENEW_EVERY_MS);
  await flush();
  expect(convex.calls).toEqual([]);
  document.visibilityState = "visible";
  jest.advanceTimersByTime(BATON_RENEW_EVERY_MS);
  await flush();
  expect(convex.names()).toEqual(["renew"]);
  release();
});

test("a slow renewal reply that arrives after the release restarts nothing", async () => {
  let answer: (value: unknown) => void = () => {};
  const convex = fakeConvex((name) =>
    name === "renew"
      ? new Promise((resolve) => (answer = resolve))
      : Promise.resolve({ status: "released" }),
  );
  const release = holdSteerBaton(convex, CONVERSATION, 7);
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

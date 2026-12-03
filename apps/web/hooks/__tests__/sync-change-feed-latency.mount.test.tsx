import { setScopeCursor } from "../../test-helpers/scope-replay-fixtures";
import { expect, mock, test } from "bun:test";
import { api } from "@codecast/convex/convex/_generated/api";
import { getFunctionName } from "convex/server";
import { act } from "react";
import { mountWeb } from "../../test-helpers/mountWeb";
import { useInboxStore } from "../../store/inboxStore";
import { initialScope } from "../../store/scope-sync-state";
import { initialScopeSubscriptionState } from "../../store/scope-subscriptions";
import { resetInboxReplayLanes } from "../inbox-replay-lane";
import { useScopedSyncChangeFeed } from "../use-scope-subscriptions";
import { createCatchUpRunner } from "../use-sync-change-feed";
import type { ScopeHead, ScopeHeadsWake } from "../sync-heads";

const scope = "user:viewer";
const headsAt = (position: number) => ({
  a: 1 as const,
  v: 1,
  h: [[position, 0] as [number, number]],
});
const flushMicrotasks = () =>
  act(async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });

test("a head push runs catch-up at once and folds a burst into one trailing run", async () => {
  const run = Object.assign(
    mock((_scopes?: readonly string[]) => {}),
    {
      cancel: () => {},
      noteHeads: mock((_wake: ScopeHeadsWake) => {}),
    },
  );
  const makeRunner = () => run;
  function Probe() {
    useScopedSyncChangeFeed(makeRunner, resetInboxReplayLanes, {
      debounceMs: 150,
      tickMs: 60_000,
    });
    return null;
  }
  const { backend, clock } = await mountWeb(<Probe />, {
    clock: true,
    setup(backend, state) {
      useInboxStore.setState({
        syncRole: "host",
        clientStateInitialized: true,
        scopeSubscriptions: initialScopeSubscriptionState(),
      });
      state.syncTable("currentUser", { _id: "viewer" });
      backend.set(api.syncLog.getHeads, ({ scopes }) => ({
        a: 1 as const,
        v: 1,
        h: scopes.map((): [number, number] => [1, 0]),
      }));
    },
  });
  await flushMicrotasks();
  await clock!.advance(1_000);
  run.mockClear();
  run.noteHeads.mockClear();

  await act(async () => backend.set(api.syncLog.getHeads, headsAt(2)));
  await flushMicrotasks();
  expect(run).toHaveBeenCalledTimes(1);
  expect(run.mock.calls[0][0]).toEqual([scope]);
  expect(run.noteHeads).toHaveBeenLastCalledWith({
    scopes: [scope],
    authState: "authenticated",
    v: 1,
    heads: [{ scope_key: scope, position: 2, floor: 0 }],
  });

  await act(async () => backend.set(api.syncLog.getHeads, headsAt(3)));
  await flushMicrotasks();
  await act(async () => backend.set(api.syncLog.getHeads, headsAt(4)));
  await flushMicrotasks();
  expect(run).toHaveBeenCalledTimes(1);

  await clock!.advance(150);
  expect(run).toHaveBeenCalledTimes(2);
  expect(run.mock.calls[1][0]).toEqual([scope]);
  await clock!.advance(1_000);
  expect(run).toHaveBeenCalledTimes(2);
});

const liveAt = (position: number) => ({
  scopes: [scope],
  authState: "authenticated" as const,
  v: 1,
  heads: [{ scope_key: scope, position, floor: 0 }],
});

async function mountLiveScope() {
  const mounted = await mountWeb(null, {
    setup(backend, state) {
      useInboxStore.setState({
        syncRole: "host",
        clientStateInitialized: true,
      });
      state.syncTable("currentUser", { _id: "viewer" });
      backend.set(api.syncLog.getHeads, headsAt(6));
      backend.set(api.syncLog.getRange, {
        actions: [],
        nextFrom: 6,
        hasMore: false,
      });
    },
  });
  const state = mounted.store.getState();
  setScopeCursor(state, scope, 5);
  state.restoreScopeReplay(mounted.store.getState().scopeRecords, {
    [scope]: { ...initialScope, state: "live", v: 1 },
  });
  const headCalls = () =>
    mounted.backend.queryRequests.filter(
      ({ name }) => name === getFunctionName(api.syncLog.getHeads),
    ).length;
  let settled = Promise.withResolvers<void>();
  const run = createCatchUpRunner(mounted.backend.client, {
    onSettled: () => settled.resolve(),
    onError: (error) => settled.reject(error),
  });
  const step = async (wake: ScopeHeadsWake) => {
    settled = Promise.withResolvers<void>();
    run.noteHeads(wake);
    run([scope]);
    await settled.promise;
  };
  return { ...mounted, run, step, headCalls };
}

test("a scoped catch-up skips getHeads when the pushed head matches the applied cursor", async () => {
  const { run, step, headCalls } = await mountLiveScope();
  try {
    const before = headCalls();
    await step(liveAt(5));
    expect(headCalls()).toBe(before);
    await step(liveAt(6));
    expect(headCalls()).toBe(before + 1);
  } finally {
    run.cancel();
  }
});

test("a pushed head at the cursor still asks getHeads when its protocol or floor moved", async () => {
  const { run, step, headCalls } = await mountLiveScope();
  try {
    const before = headCalls();
    await step({ ...liveAt(5), v: 2 });
    expect(headCalls()).toBe(before + 1);
    await step({
      ...liveAt(5),
      heads: [{ scope_key: scope, position: 5, floor: 6 }],
    });
    expect(headCalls()).toBe(before + 2);
  } finally {
    run.cancel();
  }
});

test("a revoked slot or a signed-out reply clears the cached head so getHeads runs", async () => {
  const { run, step, headCalls, backend, store } = await mountLiveScope();
  try {
    const before = headCalls();
    await step(liveAt(5));
    expect(headCalls()).toBe(before);
    backend.set(api.syncLog.getHeads, { a: 1 as const, v: 1, h: [null] });
    await step({ ...liveAt(5), heads: [] });
    expect(headCalls()).toBe(before + 1);
    expect(store.getState().scopeRecords.cursors[scope]).toBeUndefined();

    setScopeCursor(store.getState(), scope, 5);
    store.getState().restoreScopeReplay(store.getState().scopeRecords, {
      [scope]: { ...initialScope, state: "live", v: 1 },
    });
    await step(liveAt(5));
    expect(headCalls()).toBe(before + 1);
    backend.set(api.syncLog.getHeads, { a: 0 as const, v: 1, h: [] });
    await step({ ...liveAt(5), authState: "unauthenticated", heads: [] });
    expect(headCalls()).toBe(before + 2);
  } finally {
    run.cancel();
  }
});

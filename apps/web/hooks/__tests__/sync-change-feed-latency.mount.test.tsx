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
import type { ScopeHead } from "../sync-heads";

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
      noteHeads: mock((_heads: readonly ScopeHead[]) => {}),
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
  expect(run.noteHeads).toHaveBeenLastCalledWith([
    { scope_key: scope, position: 2, floor: 0 },
  ]);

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

test("a scoped catch-up skips getHeads when the pushed head matches the applied cursor", async () => {
  const { backend, store } = await mountWeb(null, {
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
  const state = store.getState();
  setScopeCursor(state, scope, 5);
  state.restoreScopeReplay(store.getState().scopeRecords, {
    [scope]: { ...initialScope, state: "live", v: 1 },
  });
  const headCalls = () =>
    backend.queryRequests.filter(
      ({ name }) => name === getFunctionName(api.syncLog.getHeads),
    );
  const runOnce = async (heads: ScopeHead[]) => {
    const settled = Promise.withResolvers<void>();
    const run = createCatchUpRunner(backend.client, {
      onSettled: settled.resolve,
      onError: settled.reject,
    });
    try {
      run.noteHeads(heads);
      run([scope]);
      await settled.promise;
    } finally {
      run.cancel();
    }
  };

  const before = headCalls().length;
  await runOnce([{ scope_key: scope, position: 5, floor: 0 }]);
  expect(headCalls().length).toBe(before);

  await runOnce([{ scope_key: scope, position: 6, floor: 0 }]);
  expect(headCalls().length).toBe(before + 1);
  expect((headCalls().at(-1)!.args as any).scopes).toEqual([scope]);
});

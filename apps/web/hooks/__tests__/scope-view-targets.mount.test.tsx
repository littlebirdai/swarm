import { expect, test } from "bun:test";
import { act } from "react";
import { getFunctionName, type FunctionReference } from "convex/server";
import type { PlatformStoreInternals } from "@platform/engine";
import { TabParamsCtx } from "../../lib/tabParams";
import { mountWeb } from "../../test-helpers/mountWeb";
import { scopeRecordFixture } from "../../test-helpers/scope-replay-fixtures";
import { useInboxStore } from "../../store/inboxStore";
import { initialScope } from "../../store/scope-sync-state";
import { resetInboxReplayLanes } from "../inbox-replay-lane";
import { useOpenScopeRow } from "../use-open-scope-row";
import {
  useScopeViewTarget,
  useScopeViewTargets,
} from "../use-scope-view-target";
import { useScopeSubscriptions } from "../use-scope-subscriptions";
import { catchUp } from "../use-sync-change-feed";

const project = "a".repeat(32);
const doc = "b".repeat(32);
const scope = `project:${project}`;
const row = { _id: doc, workspace: "team:team", home_scope: scope };

function ProjectProbe() {
  useScopeViewTarget("project", project);
  return null;
}

function DocProbe() {
  useOpenScopeRow("doc", doc);
  return null;
}

function projectTab(visible: boolean) {
  return (
    <TabParamsCtx.Provider
      value={{
        tabId: "project",
        pathname: "/projects",
        params: {},
        searchParams: new URLSearchParams(),
        isActive: visible,
        isVisible: visible,
      }}
    >
      <ProjectProbe />
    </TabParamsCtx.Provider>
  );
}

test("a mounted scope view releases its target on hide and unmount", async () => {
  const mounted = await mountWeb(projectTab(true));
  const targets = () =>
    Object.values(mounted.store.getState().scopeViewTargets);
  expect(targets()).toEqual([[{ kind: "project", id: project }]]);
  await mounted.rerender(projectTab(false));
  expect(targets()).toEqual([]);
  await mounted.rerender(projectTab(true));
  expect(targets()).toEqual([[{ kind: "project", id: project }]]);
  await mounted.close();
  expect(targets()).toEqual([]);
});

function prepareReplay() {
  useInboxStore.setState({
    syncRole: "host",
    clientStateInitialized: true,
    currentUser: { _id: "viewer" },
    teams: [{ _id: "team" }],
    projects: { [project]: { _id: project, workspace: "team:team" } },
    docs: { [doc]: row },
    scopeMachine: {
      [scope]: { ...initialScope, state: "live", teamId: "team" },
    },
    scopeRecords: scopeRecordFixture({ [scope]: { position: 3, v: 1 } }),
  } as any);
}

function MultiTargetView() {
  useScopeViewTargets([
    { kind: "project", id: project },
    { kind: "doc", id: doc },
  ]);
  return null;
}

function FollowerView({ open = true }: { open?: boolean }) {
  useScopeSubscriptions();
  return open ? <MultiTargetView /> : null;
}

test("a follower keeps deferred rows when a view republishes equivalent targets", async () => {
  const mounted = await mountWeb(null, {
    setup() {
      prepareReplay();
      useInboxStore.setState({
        syncRole: "follower",
        scopeMachine: {
          [scope]: { ...initialScope, state: "evicted", teamId: "team" },
        },
      });
    },
  });
  const key = `docs:${doc}`;
  await seedProtection();
  await mounted.rerender(<FollowerView />);
  await act(async () => {
    useInboxStore.getState().applyReplicatedScopeRemoval({
      key: "docs",
      kind: "scopeRemoval",
      ids: [doc],
      scope,
      reason: "evicted",
      cursor: null,
    });
  });
  const before = useInboxStore.getState().scopeViewTargets;
  const [owner] = Object.keys(before);
  expect(before[owner]).toHaveLength(2);
  expect(useInboxStore.getState().scopeRecords.deferred[key]?.reason).toBe(
    "evicted",
  );

  let cleared = false;
  const unsubscribe = useInboxStore.subscribe((state) => {
    if (!state.scopeViewTargets[owner]) cleared = true;
  });
  try {
    await mounted.rerender(<FollowerView />);
    expect(useInboxStore.getState().docs[doc]).toMatchObject(row);
    expect(cleared).toBe(false);
    expect(useInboxStore.getState().scopeViewTargets).toBe(before);
    expect(useInboxStore.getState().scopeRecords.deferred[key]?.reason).toBe(
      "evicted",
    );
  } finally {
    unsubscribe();
  }
  await mounted.rerender(<FollowerView open={false} />);
  expect(useInboxStore.getState().docs[doc]).toBeUndefined();
  expect(useInboxStore.getState().scopeRecords.deferred[key]).toBeUndefined();
  await mounted.close();
});

function replayBackend() {
  const calls: string[] = [];
  return {
    calls,
    async query(
      ref: FunctionReference<"query">,
      args: { scopes?: string[]; attempt?: string },
    ) {
      const name = getFunctionName(ref);
      calls.push(name);
      if (name === "syncLog:getHeads")
        return {
          a: 1,
          v: 1,
          h: args.scopes?.map((key) => (key === scope ? [8, 0] : [0, 0])),
        };
      if (name === "syncLog:scopeSnapshot")
        return {
          status: "ok",
          v: 1,
          attempt: args.attempt,
          snapshotPosition: 7,
          windowFloor: null,
          done: true,
          next: null,
          pages: [
            { table: "docs", rows: [{ ...row, title: "Refilled document" }] },
          ],
        };
      if (name === "syncLog:scopeSettle")
        return {
          status: "ok",
          v: 1,
          attempt: args.attempt,
          last: true,
          head: 8,
          actions: [],
          pending: [],
          lifecycle: [],
        };
      throw new Error(`Unexpected replay query ${name}`);
    },
  };
}

async function seedProtection() {
  const engine = useInboxStore.getState() as unknown as PlatformStoreInternals;
  expect(await engine._seedOutboxProtection?.(async () => [])).toBe(true);
}

test("host eviction preserves a row held by an open view until the view closes", async () => {
  const mounted = await mountWeb(<DocProbe />, { setup: prepareReplay });
  const client = replayBackend();
  try {
    await seedProtection();
    expect(Object.values(useInboxStore.getState().scopeViewTargets)).toEqual([
      [{ kind: "doc", id: doc }],
    ]);
    await act(() => catchUp(client));
    expect(useInboxStore.getState().docs[doc]).toMatchObject(row);
    expect(
      useInboxStore.getState().scopeRecords.deferred[`docs:${doc}`]?.reason,
    ).toBe("evicted");
    await mounted.rerender(null);
    await act(async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(useInboxStore.getState().docs[doc]).toBeUndefined();
    expect(
      useInboxStore.getState().scopeRecords.deferred[`docs:${doc}`],
    ).toBeUndefined();
  } finally {
    resetInboxReplayLanes(client);
  }
});

test("opening an evicted project subscribes again and refills through snapshot and settle", async () => {
  const mounted = await mountWeb(null, { setup: prepareReplay });
  const client = replayBackend();
  try {
    await seedProtection();
    await act(() => catchUp(client));
    expect(useInboxStore.getState().docs[doc]).toBeUndefined();
    expect(
      useInboxStore.getState().scopeRecords.cursors[scope],
    ).toBeUndefined();
    expect(useInboxStore.getState().scopeMachine[scope].state).toBe("evicted");
    client.calls.length = 0;

    await mounted.rerender(<ProjectProbe />);
    await act(async () => {
      useInboxStore.getState().reconcileScopeSubscriptions();
      await catchUp(client);
    });
    expect(client.calls).toEqual([
      "syncLog:getHeads",
      "syncLog:scopeSnapshot",
      "syncLog:scopeSettle",
    ]);
    expect(useInboxStore.getState().scopeMachine[scope].state).toBe("live");
    expect(useInboxStore.getState().scopeRecords.cursors[scope]?.position).toBe(
      8,
    );
    expect(useInboxStore.getState().docs[doc]?.title).toBe("Refilled document");
  } finally {
    resetInboxReplayLanes(client);
  }
});

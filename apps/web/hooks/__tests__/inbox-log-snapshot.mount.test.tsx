import type { PlatformStoreInternals } from "@platform/engine";
import { setScopeCursor } from "../../test-helpers/scope-replay-fixtures";
import { expect, spyOn, test } from "bun:test";
import { api } from "@codecast/convex/convex/_generated/api";
import { getFunctionName } from "convex/server";
import { act } from "react";
import { mountWeb } from "../../test-helpers/mountWeb";
import { webBuilders } from "../../test-helpers/builders";
import { syncInflightCount } from "../../store/syncActivity";
import { useInboxStore } from "../../store/inboxStore";
import { useLiveInboxSessions } from "../useLiveInboxSessions";
import { catchUpScope, useSyncChangeFeed } from "../use-sync-change-feed";
import { pending } from "../../test-helpers/testConvex";
import { emitSyncWake } from "../syncWake";
import { useQuery } from "convex/react";

const scope = "user:viewer";

function Inbox({ snapshot }: { snapshot: boolean }) {
  useQuery(api.syncLog.getHeads, { scopes: [scope] });
  const { loading } = useLiveInboxSessions(snapshot);
  return <span>{loading ? "loading" : "ready"}</span>;
}

test("the host reads one positioned snapshot and retries only on recovery", async () => {
  const row = webBuilders("inbox-log-snapshot").session.build();
  let position = 3;
  const random = spyOn(Math, "random").mockReturnValue(0.5);
  try {
    const { backend, clock, container, store } = await mountWeb(
      <Inbox snapshot />,
      {
        clock: true,
        setup(backend, state) {
          useInboxStore.setState({ syncRole: "host" });
          backend.set(api.syncLog.getHeads, { h: [null], v: 1, a: 1 });
          state.syncTable("currentUser", { _id: "viewer" });
          state.syncTable("sessions", [{ ...row, title: "Current" }]);
          setScopeCursor(state, scope, 4);
          backend.set(api.inboxLists.listInboxSessions, () => ({
            sessions: [{ ...row, title: `Snapshot ${position}` }],
            hidden_count: 0,
            truncated: [],
            checkpoint: { scope, position },
          }));
        },
      },
    );
    const reads = () =>
      backend.queryRequests
        .filter(
          ({ name }) =>
            name === getFunctionName(api.inboxLists.listInboxSessions),
        )
        .map(({ args }) => args);
    await clock!.advance(1);
    expect(reads()).toEqual([
      expect.objectContaining({ checkpoint: true, _probe: expect.any(Number) }),
    ]);
    expect(store.getState().sessions[row._id]?.title).toBe("Current");
    expect(container.textContent).toBe("loading");
    position = 4;
    await clock!.advance(15_000);
    expect(store.getState().sessions[row._id]?.title).toBe("Snapshot 4");
    expect(store.getState().scopeRecords.cursors[scope]?.position).toBe(4);
    expect(container.textContent).toBe("ready");
    for (let i = 0; i < 3; i++) {
      await clock!.advance(20_000);
      await act(async () => backend.ping());
    }
    expect(reads()).toHaveLength(2);
    await act(async () => emitSyncWake());
    await clock!.advance(7_500);
    expect(reads()).toHaveLength(3);
  } finally {
    random.mockRestore();
  }
});

test("a panel host reads the list once without a subscription and a follower opens no inbox feed", async () => {
  const list = api.inboxLists.listInboxSessions;
  const { backend, clock, rerender } = await mountWeb(
    <Inbox snapshot={false} />,
    {
      clock: true,
      setup(backend) {
        useInboxStore.setState({ syncRole: "host" });
        backend.set(api.syncLog.getHeads, { h: [null], v: 1, a: 1 });
        backend.set(list, { sessions: [], hidden_count: 0, truncated: [] });
      },
    },
  );
  const reads = () =>
    backend.queryRequests.filter(({ name }) => name === getFunctionName(list));
  await clock!.advance(1);
  expect(reads()).toHaveLength(1);
  expect(reads()[0].args).toMatchObject({ _probe: expect.any(Number) });
  await clock!.advance(60_000);
  expect(reads()).toHaveLength(1);
  await act(async () => useInboxStore.setState({ syncRole: "follower" }));
  await rerender(<Inbox snapshot />);
  await act(async () => emitSyncWake());
  await clock!.advance(30_000);
  expect(reads()).toHaveLength(1);
});

function InboxWithReplay() {
  useSyncChangeFeed();
  const { loading } = useLiveInboxSessions(true);
  return <span>{loading ? "loading" : "ready"}</span>;
}

const list = api.inboxLists.listInboxSessions;
const heads = api.syncLog.getHeads;
const range = api.syncLog.getRange;
const byIds = api.inboxShelves.getInboxSessionsByIds;

const headAt = (position: number) => ({
  h: [[position, 0]] as [number, number][],
  v: 1,
  a: 1 as const,
});

const snapshotAt = (position: number, sessions: unknown[]) => ({
  sessions,
  hidden_count: 0,
  truncated: [],
  checkpoint: { scope, position },
});

const edit = (id: string, position: number, title: string) => ({
  entity_type: "conversations",
  entity_id: id,
  position,
  op: "upsert" as const,
  patch: { title },
});

test("the snapshot settles on the first attempt while writes move the log past its checkpoint", async () => {
  const build = webBuilders("busy-inbox").session.build;
  const row = build({ title: "At snapshot", user_id: "viewer" });
  const latest = build({ title: "Latest at snapshot", user_id: "viewer" });
  const unrelated = build({ title: "Unrelated original", user_id: "viewer" });
  const claimed = build({
    user_id: "runner",
    owner_user_id: "viewer",
    owned_by_me: true,
    team_id: "team",
  });
  const { backend, clock, container, store } = await mountWeb(
    <InboxWithReplay />,
    {
      clock: true,
      setup(backend, state) {
        useInboxStore.setState({
          syncRole: "host",
          clientStateInitialized: true,
        });
        state.syncTable("currentUser", { _id: "viewer" });
        state.syncTable("sessions", [unrelated]);
        void (
          state as unknown as PlatformStoreInternals
        )._seedOutboxProtection?.(async () => []);
        setScopeCursor(state, scope, 4);
        backend.set(heads, headAt(4));
        backend.set(list, pending);
        backend.set(byIds, ({ ids }) => ({
          status: "ok" as const,
          sessions: ids.includes(latest._id) ? [latest] : [],
        }));
        backend.set(range, {
          actions: [
            edit(latest._id, 5, "Earlier than snapshot"),
            {
              entity_type: "session_owner",
              entity_id: `session-owner:${claimed._id}`,
              position: 6,
              op: "scope_removed",
            },
            edit(unrelated._id, 7, "Unrelated replay"),
            edit(row._id, 8, "Newest replay"),
          ],
          nextFrom: 8,
          hasMore: false,
        });
      },
    },
  );
  const titles: string[] = [];
  const off = store.subscribe((state) => {
    const title = state.sessions[latest._id]?.title;
    if (title !== undefined) titles.push(title);
  });
  try {
    await (
      store.getState() as unknown as PlatformStoreInternals
    )._seedOutboxProtection?.(async () => []);
    await clock!.advance(1);
    for (const position of [5, 6, 8]) {
      await act(async () => backend.set(heads, headAt(position)));
      await clock!.advance(1000);
    }
    await act(async () =>
      backend.set(list, snapshotAt(6, [row, latest, claimed])),
    );
    await clock!.advance(1500);
    expect(container.textContent).toBe("ready");
    expect(store.getState().scopeRecords.cursors[scope]?.position).toBe(8);
    expect(store.getState().sessions[row._id]?.title).toBe("Newest replay");
    expect(store.getState().sessions[unrelated._id]?.title).toBe(
      "Unrelated replay",
    );
    expect(store.getState().sessions[claimed._id]).toBeUndefined();
    expect(backend.queryRequests).toContainEqual(
      expect.objectContaining({
        name: getFunctionName(byIds),
        args: expect.objectContaining({
          ids: expect.arrayContaining([claimed._id]),
        }),
      }),
    );
    expect(store.getState().liveInboxIds.has(claimed._id)).toBe(false);
    expect(titles).toContain("Latest at snapshot");
    expect(titles).not.toContain("Earlier than snapshot");
    const original = store.getState().sessions[latest._id];
    await act(async () => {
      backend.set(range, {
        actions: [edit(latest._id, 9, "Latest at snapshot")],
        nextFrom: 9,
        hasMore: false,
      });
      backend.set(heads, headAt(9));
    });
    await clock!.advance(1500);
    expect(store.getState().scopeRecords.cursors[scope]?.position).toBe(9);
    expect(store.getState().sessions[latest._id]).toBe(original);
    expect(
      backend.queryRequests.filter(
        ({ name }) => name === getFunctionName(list),
      ),
    ).toHaveLength(1);
  } finally {
    off();
  }
});

test("a snapshot read waits for a replay page suspended in by-IDs work", async () => {
  const build = webBuilders("inbox-replay-await").session.build;
  const row = build({ title: "Before", user_id: "viewer" });
  const fetched = build({ user_id: "viewer" });
  let releasePage = false;
  const { backend, clock, container, store } = await mountWeb(
    <InboxWithReplay />,
    {
      clock: true,
      setup(backend, state) {
        useInboxStore.setState({
          syncRole: "host",
          clientStateInitialized: true,
        });
        state.syncTable("currentUser", { _id: "viewer" });
        state.syncTable("sessions", [row]);
        setScopeCursor(state, scope, 4);
        backend.set(heads, headAt(6));
        backend.set(byIds, pending);
        backend.set(list, () =>
          releasePage
            ? snapshotAt(6, [{ ...row, title: "Newer" }])
            : snapshotAt(4, [row]),
        );
        backend.set(range, {
          actions: [
            edit(row._id, 5, "Newer"),
            {
              entity_type: "conversations",
              entity_id: fetched._id,
              position: 6,
              op: "upsert",
            },
          ],
          nextFrom: 6,
          hasMore: false,
        });
      },
    },
  );
  expect(store.getState().sessions[row._id]?.title).toBe("Before");
  expect(store.getState().scopeRecords.cursors[scope]?.position).toBe(4);
  await clock!.advance(1);
  expect(
    backend.queryRequests.filter(({ name }) => name === getFunctionName(list)),
  ).toHaveLength(0);
  expect(store.getState().sessions[row._id]?.title).toBe("Before");
  expect(container.textContent).toBe("loading");
  releasePage = true;
  await act(async () =>
    backend.set(byIds, { status: "ok", sessions: [fetched] }),
  );
  expect(store.getState().scopeRecords.cursors[scope]?.position).toBe(6);
  expect(store.getState().sessions[row._id]?.title).toBe("Newer");
  expect(
    backend.queryRequests.filter(({ name }) => name === getFunctionName(list)),
  ).toHaveLength(1);
  expect(container.textContent).toBe("ready");
});

test("a replay gap starts a new snapshot before the old request finishes", async () => {
  const row = webBuilders("inbox-gap-reset").session.build();
  const reads = () =>
    backend.queryRequests.filter(({ name }) => name === getFunctionName(list));
  let firstProbe: number | undefined;
  const { backend, clock, store } = await mountWeb(<InboxWithReplay />, {
    clock: true,
    setup(backend, state) {
      useInboxStore.setState({
        syncRole: "host",
        clientStateInitialized: true,
      });
      state.syncTable("currentUser", { _id: "viewer" });
      setScopeCursor(state, scope, 4);
      backend.set(api.syncLog.getHeads, {
        h: [[4, 0]],
        v: 1,
        a: 1,
      });
      backend.set(api.syncLog.scopeSnapshot, ({ attempt }) => ({
        status: "ok" as const,
        attempt,
        v: 1 as const,
        snapshotPosition: 8,
        windowFloor: null,
        pages: [],
        next: null,
        done: true,
      }));
      backend.set(api.syncLog.scopeSettle, ({ attempt }) => ({
        status: "ok" as const,
        attempt,
        v: 1 as const,
        head: 8,
        nextFrom: 8,
        last: true as const,
        actions: [],
        pending: [],
        lifecycle: [],
      }));
      backend.set(list, ({ _probe }) => {
        firstProbe ??= _probe;
        return _probe === firstProbe
          ? pending
          : {
              sessions: [{ ...row, title: "Replacement" }],
              hidden_count: 0,
              truncated: [],
              checkpoint: { scope, position: 8 },
            };
      });
    },
  });
  await clock!.advance(1);
  expect(reads()).toHaveLength(1);
  await act(async () =>
    backend.set(api.syncLog.getHeads, {
      h: [[8, 7]],
      v: 1,
      a: 1,
    }),
  );
  await clock!.advance(1500);
  await clock!.advance(1);
  expect(reads()).toHaveLength(2);
  expect(store.getState().sessions[row._id]?.title).toBe("Replacement");
  await act(async () =>
    backend.set(list, {
      sessions: [{ ...row, title: "Superseded" }],
      hidden_count: 0,
      truncated: [],
      checkpoint: { scope, position: 8 },
    }),
  );
  expect(store.getState().sessions[row._id]?.title).toBe("Replacement");
});

function ReplayWithOptionalSnapshot({ show }: { show: boolean }) {
  useSyncChangeFeed();
  return show ? <Inbox snapshot /> : null;
}

test("disposing a queued snapshot releases its activity while replay is still waiting", async () => {
  const row = webBuilders("dispose-queued-snapshot").session.build();
  const ui = await mountWeb(<ReplayWithOptionalSnapshot show />, {
    clock: true,
    setup(backend, state) {
      useInboxStore.setState({
        syncRole: "host",
        clientStateInitialized: true,
      });
      state.syncTable("currentUser", { _id: "viewer" });
      setScopeCursor(state, scope, 4);
      backend.set(heads, headAt(5));
      backend.set(range, {
        actions: [
          {
            entity_type: "conversations",
            entity_id: row._id,
            position: 5,
            op: "upsert",
          },
        ],
        nextFrom: 5,
        hasMore: false,
      });
      backend.set(byIds, pending);
      backend.set(list, snapshotAt(5, [row]));
    },
  });
  const before = syncInflightCount();
  await ui.clock!.advance(1);
  expect(syncInflightCount()).toBe(before + 1);
  await ui.rerender(<ReplayWithOptionalSnapshot show={false} />);
  expect(syncInflightCount()).toBe(before);
  await act(async () => emitSyncWake());
  await ui.rerender(<span />);
  expect(syncInflightCount()).toBe(0);
});

test("a replay page times out and hands the lane to the waiting snapshot", async () => {
  const row = webBuilders("timed-replay-lane").session.build({
    title: "Snapshot",
  });
  const ui = await mountWeb(<Inbox snapshot />, {
    clock: true,
    setup(backend, state) {
      useInboxStore.setState({ syncRole: "host" });
      state.syncTable("currentUser", { _id: "viewer" });
      setScopeCursor(state, scope, 4);
      backend.set(heads, headAt(5));
      backend.set(range, {
        actions: [
          {
            entity_type: "conversations",
            entity_id: row._id,
            position: 5,
            op: "upsert",
          },
        ],
        nextFrom: 5,
        hasMore: false,
      });
      backend.set(byIds, pending);
      backend.set(list, snapshotAt(5, [row]));
    },
  });
  await act(async () => {
    void catchUpScope(
      ui.backend.client,
      { scope_key: scope, position: 5, floor: 0 },
      new Set(),
    );
  });
  await ui.clock!.advance(1);
  expect(ui.container.textContent).toBe("loading");
  await ui.clock!.advance(19_999);
  expect(ui.store.getState().scopeMachine[scope]?.fails).toBe(1);
  expect(ui.container.textContent).toBe("ready");
  expect(syncInflightCount()).toBe(0);
  await act(async () =>
    ui.backend.set(byIds, {
      status: "ok",
      sessions: [{ ...row, title: "Late" }],
    }),
  );
  expect(ui.store.getState().sessions[row._id]?.title).toBe("Snapshot");
  expect(ui.store.getState().scopeRecords.cursors[scope]?.position).toBe(4);
});

test("changing accounts cancels the old replay and discards its late reply", async () => {
  const old = webBuilders("old-account-replay").session.build();
  const next = webBuilders("next-account-snapshot").session.build();
  const newScope = "user:other";
  const ui = await mountWeb(<InboxWithReplay />, {
    clock: true,
    setup(backend, state) {
      useInboxStore.setState({
        syncRole: "host",
        clientStateInitialized: true,
      });
      state.syncTable("currentUser", { _id: "viewer" });
      setScopeCursor(state, scope, 4);
      setScopeCursor(state, newScope, 4);
      backend.set(heads, headAt(5));
      backend.set(range, {
        actions: [
          {
            entity_type: "conversations",
            entity_id: old._id,
            position: 5,
            op: "upsert",
          },
        ],
        nextFrom: 5,
        hasMore: false,
      });
      backend.set(byIds, pending);
      backend.set(list, snapshotAt(5, [old]));
    },
  });
  await ui.clock!.advance(1);
  expect(syncInflightCount()).toBe(2);
  await act(async () => {
    ui.backend.set(heads, {
      h: [[4, 0]],
      v: 1,
      a: 1,
    });
    ui.backend.set(list, {
      ...snapshotAt(4, [next]),
      checkpoint: { scope: newScope, position: 4 },
    });
    ui.store.getState().syncTable("currentUser", { _id: "other" });
  });
  await ui.clock!.advance(1);
  expect(syncInflightCount()).toBe(0);
  expect(ui.store.getState().sessions[next._id]).toBeDefined();
  await act(async () =>
    ui.backend.set(byIds, { status: "ok", sessions: [old] }),
  );
  expect(ui.store.getState().sessions[old._id]).toBeUndefined();
});

test("switching accounts gives the first snapshot its own recovery interval", async () => {
  const newScope = "user:other";
  const row = webBuilders("immediate-new-account-snapshot").session.build();
  const ui = await mountWeb(<Inbox snapshot />, {
    clock: true,
    setup(backend, state) {
      useInboxStore.setState({ syncRole: "host" });
      state.syncTable("currentUser", { _id: "viewer" });
      setScopeCursor(state, scope, 4);
      setScopeCursor(state, newScope, 4);
      backend.set(heads, headAt(4));
      backend.set(list, snapshotAt(4, []));
    },
  });
  await ui.clock!.advance(1);
  expect(ui.container.textContent).toBe("ready");
  await act(async () => {
    ui.backend.set(list, {
      ...snapshotAt(4, [row]),
      checkpoint: { scope: newScope, position: 4 },
    });
    ui.store.getState().syncTable("currentUser", { _id: "other" });
  });
  await ui.rerender(<Inbox snapshot />);
  expect(ui.container.textContent).toBe("loading");
  await ui.clock!.advance(1);
  expect(ui.container.textContent).toBe("ready");
  expect(ui.store.getState().sessions[row._id]).toBeDefined();
});

test("an interrupted ownership check is retried before the new live ids commit", async () => {
  const row = webBuilders("interrupted-owner-snapshot").session.build({
    user_id: "runner",
    owner_user_id: "viewer",
    owned_by_me: true,
  });
  const ui = await mountWeb(<Inbox snapshot />, {
    clock: true,
    setup(backend, state) {
      useInboxStore.setState({ syncRole: "host" });
      state.syncTable("currentUser", { _id: "viewer" });
      state.syncTable("sessions", [row]);
      state.setLiveInboxIds([row._id]);
      setScopeCursor(state, scope, 4);
      backend.set(heads, headAt(4));
      backend.set(list, snapshotAt(4, []));
      backend.set(byIds, pending);
    },
  });
  await ui.clock!.advance(1);
  await ui.clock!.advance(20_000);
  expect(ui.store.getState().liveInboxIds.has(row._id)).toBe(true);
  expect(syncInflightCount()).toBe(0);
  await act(async () => ui.backend.set(byIds, { status: "ok", sessions: [] }));
  await ui.clock!.advance(15_000);
  expect(ui.store.getState().sessions[row._id]?.owned_by_me).toBe(false);
  expect(ui.store.getState().liveInboxIds.has(row._id)).toBe(false);
  expect(ui.container.textContent).toBe("ready");
});

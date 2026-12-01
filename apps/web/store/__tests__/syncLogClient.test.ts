import { scopeRecordFixture } from "../../test-helpers/scope-replay-fixtures";
import type { PlatformStoreInternals } from "@platform/engine";
import { describe, expect, test, beforeEach } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { initialScopeSubscriptionState } from "../scope-subscriptions";

// Client half of the sync-log migration (docs/architecture/sync-log-migration.md
// D5/D8): ack stamping onto pending entries, position-based retirement, and the
// scope-revocation purge. All store-local sync() functions — no server involved.

const CID = "a".repeat(32); // convex-id shaped

beforeEach(async () => {
  const state = useInboxStore.getState() as ReturnType<
    typeof useInboxStore.getState
  > &
    PlatformStoreInternals;
  await state._seedOutboxProtection?.(async () => []);
  useInboxStore.setState({
    pending: {},
    currentUser: { _id: "u1" },
    syncRole: "host",
    scopeRecords: scopeRecordFixture({}),
    syncMeta: {},
    scopeMachine: {},
    scopeSubscriptions: initialScopeSubscriptionState(),
    tasks: {},
    docs: {},
    plans: {},
    projects: {},
  } as any);
});

describe("stampSyncAck", () => {
  test("stamps entries for every store key backed by the patched table", () => {
    useInboxStore.setState({
      pending: {
        [`sessions:${CID}:inbox_dismissed_at`]: {
          type: "field",
          value: 5,
          ts: 100,
        },
        [`conversations:${CID}:inbox_dismissed_at`]: {
          type: "field",
          value: 5,
          ts: 100,
        },
      },
    } as any);
    useInboxStore
      .getState()
      .stampSyncAck(
        { conversations: { [CID]: { inbox_dismissed_at: 5 } } },
        [{ scope_key: "user:u1", position: 7 }],
        200,
      );
    const pending = useInboxStore.getState().pending as any;
    expect(pending[`sessions:${CID}:inbox_dismissed_at`].ack).toEqual([
      { s: "user:u1", p: 7 },
    ]);
    expect(pending[`conversations:${CID}:inbox_dismissed_at`].ack).toEqual([
      { s: "user:u1", p: 7 },
    ]);
  });

  test("never stamps an entry newer than the dispatch send (a later local write owns it)", () => {
    useInboxStore.setState({
      pending: {
        [`conversations:${CID}:title`]: {
          type: "field",
          value: "newer",
          ts: 300,
        },
      },
    } as any);
    useInboxStore
      .getState()
      .stampSyncAck(
        { conversations: { [CID]: { title: "older" } } },
        [{ scope_key: "user:u1", position: 7 }],
        200,
      );
    expect(
      (useInboxStore.getState().pending as any)[`conversations:${CID}:title`]
        .ack,
    ).toBeUndefined();
  });

  test("retires immediately when the scope cursor already passed the position", () => {
    useInboxStore.setState({
      pending: {
        [`conversations:${CID}:title`]: { type: "field", value: "x", ts: 100 },
      },
      scopeRecords: scopeRecordFixture({ "user:u1": { position: 10, v: 1 } }),
    } as any);
    useInboxStore
      .getState()
      .stampSyncAck(
        { conversations: { [CID]: { title: "x" } } },
        [{ scope_key: "user:u1", position: 7 }],
        200,
      );
    expect(
      (useInboxStore.getState().pending as any)[`conversations:${CID}:title`],
    ).toBeUndefined();
  });

  test("an older send of the same value never stamps a newer lock (true, false, true: tester seed 698)", () => {
    // The third send's lock holds true, as the first send wrote. The first
    // send's ack must not stamp it: the delivery past that position would
    // retire it while the third send is still in flight.
    useInboxStore.setState({
      pending: {
        [`conversations:${CID}:title`]: {
          type: "field",
          value: "true",
          ts: 100,
          lock: "L3",
        },
      },
    } as any);
    useInboxStore
      .getState()
      .stampSyncAck(
        { conversations: { [CID]: { title: "true" } } },
        [{ scope_key: "user:u1", position: 2 }],
        200,
        { local: true, lockIds: ["L1"] },
      );
    expect(
      (useInboxStore.getState().pending as any)[`conversations:${CID}:title`]
        .ack,
    ).toBeUndefined();
    useInboxStore
      .getState()
      .stampSyncAck(
        { conversations: { [CID]: { title: "true" } } },
        [{ scope_key: "user:u1", position: 4 }],
        200,
        { local: true, lockIds: ["L3"] },
      );
    expect(
      (useInboxStore.getState().pending as any)[`conversations:${CID}:title`]
        .ack,
    ).toEqual([{ s: "user:u1", p: 4 }]);
  });

  test("ignores singleton buckets and unknown tables", () => {
    useInboxStore.setState({
      pending: {
        [`conversations:${CID}:title`]: { type: "field", value: "x", ts: 100 },
      },
    } as any);
    useInboxStore.getState().stampSyncAck(
      {
        client_state: { _: { theme: "dark" } },
        nonsense: { [CID]: { a: 1 } },
      },
      [{ scope_key: "user:u1", position: 7 }],
      200,
    );
    expect(
      (useInboxStore.getState().pending as any)[`conversations:${CID}:title`]
        .ack,
    ).toBeUndefined();
  });
});

describe("retireAckedPending", () => {
  test("retires entries acked at or below the applied position, same scope only", () => {
    useInboxStore.setState({
      pending: {
        "conversations:a:title": {
          type: "field",
          value: 1,
          ts: 1,
          ack: [{ s: "user:u1", p: 5 }],
        },
        "conversations:b:title": {
          type: "field",
          value: 1,
          ts: 1,
          ack: [{ s: "user:u1", p: 9 }],
        },
        "tasks:c": { type: "exclude", ts: 1, ack: [{ s: "team:t1", p: 3 }] },
        "tasks:d:status": { type: "field", value: 1, ts: 1 },
      },
    } as any);
    useInboxStore.getState().retireAckedPending("user:u1", 7);
    const pending = useInboxStore.getState().pending as any;
    expect(pending["conversations:a:title"]).toBeUndefined(); // 5 <= 7
    expect(pending["conversations:b:title"]).toBeDefined(); // 9 > 7
    expect(pending["tasks:c"]).toBeDefined(); // other scope
    expect(pending["tasks:d:status"]).toBeDefined(); // no ack — value echo owns it
  });
});

describe("standalone scope records", () => {
  test("rejects writes through the incremental sync metadata actions", () => {
    const s = useInboxStore.getState();
    expect(() =>
      s.recordSyncMeta("synclog:v1:user:u1", { cursor: 10 }),
    ).toThrow("standalone records");
    expect(() => s.clearSyncMeta("synclog:v1:user:u1")).toThrow(
      "standalone records",
    );
  });

  test("cold head uses snapshot then settle before stamping the cursor", async () => {
    const { catchUpScope } = require("../../hooks/use-sync-change-feed");
    const { getFunctionName } = require("convex/server");
    const scope = "user:u1";
    const queries: string[] = [];
    const convex = {
      async query(fn: any, { attempt, v }: any) {
        const name = getFunctionName(fn);
        queries.push(name);
        expect(
          useInboxStore.getState().scopeRecords.cursors[scope],
        ).toBeUndefined();
        if (name === "syncLog:scopeSnapshot")
          return {
            status: "ok",
            v,
            attempt,
            snapshotPosition: 41,
            pages: [],
            windowFloor: null,
            next: null,
            done: true,
          };
        if (name === "syncLog:scopeSettle")
          return {
            status: "ok",
            v,
            attempt,
            head: 41,
            last: true,
            actions: [],
            pending: [],
            lifecycle: [],
          };
        throw new Error(name);
      },
    };
    await catchUpScope(
      convex,
      { scope_key: scope, position: 41, floor: 0 },
      new Set(),
    );
    expect(queries).toEqual(["syncLog:scopeSnapshot", "syncLog:scopeSettle"]);
    expect(useInboxStore.getState().scopeRecords.cursors[scope]?.position).toBe(
      41,
    );
  });

  test("newborn scope stamps cursor 0", async () => {
    const { catchUpScope } = require("../../hooks/use-sync-change-feed");
    const convex = {
      query: () => {
        throw new Error("Unexpected query");
      },
    };
    await catchUpScope(
      convex,
      { scope_key: "user:u1", position: 0, floor: 0 },
      new Set(),
    );
    expect(
      useInboxStore.getState().scopeRecords.cursors["user:u1"]?.position,
    ).toBe(0);
  });
});

describe("applyCargoFields (sync-log-cargo E6)", () => {
  test("merges fields onto the row, pending field lock wins, echo retires the lock, unset drops keys", () => {
    useInboxStore.setState({
      tasks: { t1: { _id: "t1", title: "old", status: "open", closed_at: 1 } },
      pending: { "tasks:t1:status": { type: "field", value: "done", ts: 1 } },
    } as any);
    const ok = useInboxStore
      .getState()
      .applyCargoFields("tasks", "t1", { title: "new", status: "open" }, [
        "closed_at",
      ]);
    expect(ok).toBe(true);
    const row = (useInboxStore.getState() as any).tasks.t1;
    expect(row.title).toBe("new");
    expect(row.status).toBe("done"); // lock wins over the stale server value
    expect("closed_at" in row).toBe(false);
    expect(
      (useInboxStore.getState() as any).pending["tasks:t1:status"],
    ).toBeDefined();
    useInboxStore
      .getState()
      .applyCargoFields("tasks", "t1", { status: "done" }, []);
    expect(
      (useInboxStore.getState() as any).pending["tasks:t1:status"],
    ).toBeUndefined(); // echo retired it
  });
  test("returns false when there is no base row (caller falls back to byIds)", () => {
    expect(
      useInboxStore
        .getState()
        .applyCargoFields("docs", "nope", { title: "x" }, []),
    ).toBe(false);
  });
  test("sessions: unset nulls; the conversations meta twin is left to its own feeders", () => {
    useInboxStore.setState({
      sessions: { c1: { _id: "c1", title: "a", subtitle: "s" } },
      conversations: { c1: { _id: "c1", title: "a", subtitle: "s" } },
      pending: {},
    } as any);
    useInboxStore
      .getState()
      .applyCargoFields("sessions", "c1", { title: "b" }, ["subtitle"]);
    const s = useInboxStore.getState() as any;
    expect(s.sessions.c1.title).toBe("b");
    expect(s.sessions.c1.subtitle).toBeNull();
    expect(s.conversations.c1.title).toBe("a");
  });
  test("a lock on a field the patch OMITS survives (a local clear is a lock with value undefined)", () => {
    useInboxStore.setState({
      tasks: { t1: { _id: "t1", title: "old", status: "open" } },
      pending: {
        "tasks:t1:assignee": { type: "field", value: undefined, ts: 1 },
      },
    } as any);
    useInboxStore
      .getState()
      .applyCargoFields("tasks", "t1", { title: "new" }, []);
    expect(
      (useInboxStore.getState() as any).pending["tasks:t1:assignee"],
    ).toBeDefined();
    useInboxStore.getState().applyCargoFields("tasks", "t1", {}, ["assignee"]);
    expect(
      (useInboxStore.getState() as any).pending["tasks:t1:assignee"],
    ).toBeUndefined();
  });
  test("sessions projection stamps are stripped from cargo like every other channel", () => {
    useInboxStore.setState({
      sessions: { c1: { _id: "c1", title: "a" } },
      pending: {},
    } as any);
    useInboxStore
      .getState()
      .applyCargoFields(
        "sessions",
        "c1",
        { title: "b", bucket: "needs_input" } as any,
        [],
      );
    const row = (useInboxStore.getState() as any).sessions.c1;
    expect(row.title).toBe("b");
    expect(row.bucket).toBeUndefined();
  });
});

const DELETE_TASK = "a".repeat(32);
const DELETE_SESSION = "b".repeat(32);

describe("applyLogPage with cargo (through catchUpScope)", () => {
  const { catchUpScope } = require("../../hooks/use-sync-change-feed");
  const scripted = (pages: any[]) => {
    const calls: any[] = [];
    return {
      calls,
      query: async (_fn: any, args: any) => {
        calls.push(args);
        return pages.shift();
      },
    };
  };
  test("a patch with a base applies directly and issues NO byIds query", async () => {
    useInboxStore.setState({
      scopeRecords: scopeRecordFixture({ ["user:u1"]: { position: 3, v: 1 } }),
      tasks: { t1: { _id: "t1", title: "old", user_id: "u1" } },
      syncLogApplyStats: { direct: 0, refetch: 0 },
    } as any);
    const convex = scripted([
      {
        actions: [
          {
            position: 4,
            entity_type: "tasks",
            entity_id: "t1",
            op: "upsert",
            patch: { title: "new" },
          },
        ],
        nextFrom: 4,
        hasMore: false,
      },
    ]);
    await catchUpScope(
      convex,
      { scope_key: "user:u1", position: 4, floor: 0 },
      new Set(),
    );
    expect((useInboxStore.getState() as any).tasks.t1.title).toBe("new");
    expect(convex.calls).toHaveLength(1); // the range only — no byIds
    expect(useInboxStore.getState().syncLogApplyStats).toEqual({
      direct: 1,
      refetch: 0,
    });
    expect(
      useInboxStore.getState().scopeRecords.cursors["user:u1"]?.position,
    ).toBe(4);
  });
  test("no base, a delete, and partial cargo all route to byIds (authorized absence prunes)", async () => {
    useInboxStore.setState({
      scopeRecords: scopeRecordFixture({ ["user:u1"]: { position: 0, v: 1 } }),
      tasks: {
        [DELETE_TASK]: { _id: DELETE_TASK, title: "keep", user_id: "u1" },
      },
      pending: {},
      syncLogApplyStats: { direct: 0, refetch: 0 },
    } as any);
    const convex = scripted([
      {
        actions: [
          {
            position: 1,
            entity_type: "tasks",
            entity_id: "t9",
            op: "upsert",
            patch: { title: "unknown base" },
          },
          {
            position: 2,
            entity_type: "tasks",
            entity_id: DELETE_TASK,
            op: "delete",
          },
          {
            position: 3,
            entity_type: "tasks",
            entity_id: "t3",
            op: "upsert",
            patch: { title: "p" },
            full: true,
            partial: true,
          },
        ],
        nextFrom: 3,
        hasMore: false,
      },
      {
        status: "ok",
        items: [
          {
            _id: "t3",
            title: "p",
            user_id: "u1",
            assignee_info: { name: "x" },
          },
        ],
      },
    ]);
    await catchUpScope(
      convex,
      { scope_key: "user:u1", position: 3, floor: 0 },
      new Set(),
    );
    const s = useInboxStore.getState() as any;
    expect(convex.calls).toHaveLength(2);
    expect(convex.calls[0].cargo).toBe(true); // opt-in rides the range call
    expect(convex.calls[1].ids.sort()).toEqual([DELETE_TASK, "t3", "t9"]);
    expect(s.tasks[DELETE_TASK]).toBeUndefined(); // authorized absence pruned the delete
    expect(s.tasks.t3.assignee_info).toEqual({ name: "x" }); // full applied, then re-enriched
    expect(s.tasks.t9).toBeUndefined();
    expect(s.syncLogApplyStats).toEqual({ direct: 0, refetch: 3 });
  });
  test("a page of cargo lands in one store write, not one per row", async () => {
    const tasks: Record<string, any> = {};
    const actions: any[] = [];
    for (let i = 0; i < 200; i++) {
      tasks[`t${i}`] = { _id: `t${i}`, title: "old", user_id: "u1" };
      actions.push({
        position: i + 1,
        entity_type: "tasks",
        entity_id: `t${i}`,
        op: "upsert",
        patch: { title: `new ${i}` },
      });
    }
    actions.push({
      position: 201,
      entity_type: "docs",
      entity_id: "d1",
      op: "upsert",
      patch: { title: "seeded" },
      full: true,
    });
    useInboxStore.setState({
      scopeRecords: scopeRecordFixture({ ["user:u1"]: { position: 0, v: 1 } }),
      tasks,
      docs: {},
      pending: {},
      syncLogApplyStats: { direct: 0, refetch: 0 },
    } as any);
    const convex = scripted([
      { actions, nextFrom: 201, hasMore: false },
      { status: "ok", docs: [{ _id: "d1", title: "seeded", user_id: "u1" }] },
    ]);
    let taskWrites = 0;
    const unsub = useInboxStore.subscribe((s: any, prev: any) => {
      if (s.tasks !== prev.tasks) taskWrites++;
    });
    try {
      await catchUpScope(
        convex,
        { scope_key: "user:u1", position: 201, floor: 0 },
        new Set(),
      );
    } finally {
      unsub();
    }
    const s = useInboxStore.getState() as any;
    expect(taskWrites).toBe(1);
    expect(s.tasks.t0.title).toBe("new 0");
    expect(s.tasks.t199.title).toBe("new 199");
    expect(s.docs.d1.title).toBe("seeded");
    expect(s.syncLogApplyStats).toEqual({ direct: 200, refetch: 1 });
  });
});

describe("applyLogPage: a delete for an id the replica does not hold needs no byIds probe", () => {
  const { catchUpScope } = require("../../hooks/use-sync-change-feed");
  test("skips the probe", async () => {
    useInboxStore.setState({
      scopeRecords: scopeRecordFixture({ ["dir:T"]: { position: 0, v: 1 } }),
      tasks: {},
      pending: {},
      syncLogApplyStats: { direct: 0, refetch: 0 },
    } as any);
    const calls: any[] = [];
    const convex = {
      query: async (_f: any, args: any) => {
        calls.push(args);
        return {
          actions: [
            {
              position: 1,
              entity_type: "tasks",
              entity_id: "private",
              op: "delete",
            },
          ],
          nextFrom: 1,
          hasMore: false,
        };
      },
    };
    await catchUpScope(
      convex,
      { scope_key: "dir:T", position: 1, floor: 0 },
      new Set(),
    );
    expect(calls).toHaveLength(1);
    expect(
      useInboxStore.getState().scopeRecords.cursors["dir:T"]?.position,
    ).toBe(1);
  });
});

describe("applyLogPage: review findings (sessions twins, seeds, projects)", () => {
  const { catchUpScope, catchUp } = require("../../hooks/use-sync-change-feed");
  const scripted = (pages: any[]) => {
    const calls: any[] = [];
    return {
      calls,
      query: async (_fn: any, args: any) => {
        calls.push(args);
        const p = pages.shift();
        if (p instanceof Error) throw p;
        return p;
      },
    };
  };
  const base = (extra: any) => ({
    scopeRecords: scopeRecordFixture({ ["user:u1"]: { position: 0, v: 1 } }),
    pending: {},
    syncLogApplyStats: { direct: 0, refetch: 0 },
    ...extra,
  });

  test("a delete for a conversation held only as a per-view twin still gets the absence probe", async () => {
    useInboxStore.setState(
      base({
        sessions: {},
        conversations: {
          [DELETE_SESSION]: { _id: DELETE_SESSION, title: "open in a tab" },
        },
        messages: { [DELETE_SESSION]: [] },
      }) as any,
    );
    const convex = scripted([
      {
        actions: [
          {
            position: 1,
            entity_type: "conversations",
            entity_id: DELETE_SESSION,
            op: "delete",
          },
        ],
        nextFrom: 1,
        hasMore: false,
      },
      { status: "ok", sessions: [] },
    ]);
    await catchUpScope(
      convex,
      { scope_key: "user:u1", position: 1, floor: 0 },
      new Set(),
    );
    expect(convex.calls).toHaveLength(2);
    expect(convex.calls[1].ids).toEqual([DELETE_SESSION]);
    const s = useInboxStore.getState() as any;
    expect(s.conversations[DELETE_SESSION]).toBeUndefined();
    expect(s.messages[DELETE_SESSION]).toBeUndefined();
  });

  test("a full sessions cargo with no base is never seeded (a card needs its stamps): byIds only", async () => {
    useInboxStore.setState(
      base({ sessions: {}, conversations: {}, messages: {} }) as any,
    );
    const convex = scripted([
      {
        actions: [
          {
            position: 1,
            entity_type: "conversations",
            entity_id: "c2",
            op: "upsert",
            full: true,
            patch: { title: "new" },
          },
        ],
        nextFrom: 1,
        hasMore: false,
      },
      {
        status: "ok",
        sessions: [
          {
            _id: "c2",
            title: "new",
            user_id: "u1",
            bucket: "needs_input",
            status: "active",
          },
        ],
      },
    ]);
    await catchUpScope(
      convex,
      { scope_key: "user:u1", position: 1, floor: 0 },
      new Set(),
    );
    expect(convex.calls).toHaveLength(2);
    expect(useInboxStore.getState().syncLogApplyStats).toEqual({
      direct: 0,
      refetch: 1,
    });
    expect((useInboxStore.getState() as any).sessions.c2.title).toBe("new");
  });

  // Project rows carry no counts joined from their tasks, so a task change
  // costs its held project nothing: each refetch recounted every task, plan
  // and doc of the project, 40 MB on a large team, once per open tab.
  test("a task status change applies directly and refetches no project", async () => {
    useInboxStore.setState(
      base({
        tasks: {
          t1: {
            _id: "t1",
            title: "a",
            status: "open",
            project_id: "p1",
            user_id: "u1",
          },
        },
        projects: { p1: { _id: "p1", name: "P" } },
      }) as any,
    );
    const convex = scripted([
      {
        actions: [
          {
            position: 1,
            entity_type: "tasks",
            entity_id: "t1",
            op: "upsert",
            patch: { status: "done" },
          },
        ],
        nextFrom: 1,
        hasMore: false,
      },
    ]);
    await catchUpScope(
      convex,
      { scope_key: "user:u1", position: 1, floor: 0 },
      new Set(),
    );
    expect(convex.calls).toHaveLength(1);
    expect((useInboxStore.getState() as any).tasks.t1.status).toBe("done");
  });

  test("a title edit refetches nothing, and an unheld project is never fetched", async () => {
    useInboxStore.setState(
      base({
        tasks: {
          t1: {
            _id: "t1",
            title: "a",
            status: "open",
            project_id: "p1",
            user_id: "u1",
          },
          t2: { _id: "t2", status: "open", project_id: "p9" },
        },
        projects: { p1: { _id: "p1", name: "P" } },
      }) as any,
    );
    const convex = scripted([
      {
        actions: [
          {
            position: 1,
            entity_type: "tasks",
            entity_id: "t1",
            op: "upsert",
            patch: { title: "b" },
          },
          {
            position: 2,
            entity_type: "tasks",
            entity_id: "t2",
            op: "upsert",
            patch: { status: "done" },
          },
        ],
        nextFrom: 2,
        hasMore: false,
      },
    ]);
    await catchUpScope(
      convex,
      { scope_key: "user:u1", position: 2, floor: 0 },
      new Set(),
    );
    expect(convex.calls).toHaveLength(1);
  });

  test("catchUp stamps each scope after its turn, never on an empty heads list", async () => {
    useInboxStore.setState({
      scopeRecords: scopeRecordFixture({ "user:u1": { position: 0, v: 1 } }),
      syncLogScopeStamps: {},
      syncLogLag: {},
    } as any);
    await catchUp(scripted([{ a: 0, v: 1 }]), undefined, {
      scopes: ["user:u1"],
    });
    expect(useInboxStore.getState().syncLogScopeStamps).toEqual({});
    await catchUp(
      scripted([
        { a: 1, v: 1, h: [[7, 0]] },
        { actions: [], nextFrom: 7, hasMore: false },
      ]),
      undefined,
      { scopes: ["user:u1"] },
    );
    expect(
      useInboxStore.getState().syncLogScopeStamps["user:u1"],
    ).toBeDefined();
    expect(
      useInboxStore.getState().syncLogScopeStamps["dir:T"],
    ).toBeUndefined();
    expect(
      useInboxStore.getState().scopeRecords.cursors["user:u1"]?.position,
    ).toBe(7);
  });

  test("one scope's failing replay blocks neither the other scopes nor the floors", async () => {
    useInboxStore.setState({
      scopeRecords: scopeRecordFixture({
        "dir:T": { position: 3, v: 1 },
        "user:u1": { position: 0, v: 1 },
      }),
      syncLogScopeStamps: {},
      syncLogLag: {},
      syncLogFloorEpoch: 0,
    } as any);
    await catchUp(
      scripted([
        {
          a: 1,
          v: 1,
          h: [
            [9, 0],
            [7, 0],
          ],
        },
        new Error("too many system operations"), // dir:T's getRange
        { actions: [], nextFrom: 7, hasMore: false },
      ]),
      undefined,
      { scopes: ["dir:T", "user:u1"] },
    );
    const s = useInboxStore.getState() as any;
    expect(s.scopeRecords.cursors["dir:T"]?.position).toBe(3); // the warm scope keeps its lower cursor
    expect(s.scopeRecords.cursors["user:u1"]?.position).toBe(7); // the cold scope still stamped
    expect(Object.keys(s.syncLogScopeStamps).sort()).toEqual(["user:u1"]);
    expect(s.scopeMachine["dir:T"].fails).toBe(1);
  });
});

describe("tasks: a cause write that leaves updated_at alone", () => {
  const { catchUpScope } = require("../../hooks/use-sync-change-feed");
  const cause = {
    signal_count: 3,
    first_seen: 1,
    last_seen: 2,
    fingerprints: ["f1"],
  };
  const task = {
    _id: "t1",
    short_id: "ct-1",
    title: "a",
    status: "open",
    updated_at: 100,
    cause,
  };

  test("a byIds refetch with a new cause.scored lands on the held row", async () => {
    useInboxStore.setState({
      scopeRecords: scopeRecordFixture({ ["dir:T"]: { position: 0, v: 1 } }),
      tasks: { t1: task },
      pending: {},
      syncLogApplyStats: { direct: 0, refetch: 0 },
    } as any);
    const scored = {
      score: 7,
      harm: 3,
      reach: 2,
      fixability: 1,
      reason: "r",
      root_cause: "c",
      at: 5,
      version: "1",
    };
    const pages: any[] = [
      {
        actions: [
          { position: 1, entity_type: "tasks", entity_id: "t1", op: "upsert" },
        ],
        nextFrom: 1,
        hasMore: false,
      },
      {
        status: "ok",
        items: [{ ...task, home_scope: "dir:T", cause: { ...cause, scored } }],
      },
    ];
    await catchUpScope(
      { query: async () => pages.shift() },
      { scope_key: "dir:T", position: 1, floor: 0 },
      new Set(),
    );
    expect((useInboxStore.getState() as any).tasks.t1.cause.scored).toEqual(
      scored,
    );
  });

  test("an unchanged row keeps its identity", () => {
    useInboxStore.setState({ tasks: { t1: task }, pending: {} } as any);
    const held = (useInboxStore.getState() as any).tasks.t1;
    useInboxStore
      .getState()
      .syncTable(
        "tasks",
        [{ ...task, cause: { ...cause, fingerprints: ["f1"] } }] as any,
        { isDelta: true } as any,
      );
    expect((useInboxStore.getState() as any).tasks.t1).toBe(held);
  });
});

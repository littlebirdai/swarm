import { beforeEach, describe, expect, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { useInboxStore } from "../inboxStore";
import { initialScopeSubscriptionState } from "../scope-subscriptions";
import { activeRevokedScopes } from "../scope-revocation-gate";
import { computePurgeSet } from "../scope-subscription-candidates";
import {
  catchUp,
  catchUpScope,
  scopeMetaKey,
} from "../../hooks/use-sync-change-feed";
import { sweepAfterHeads } from "../../hooks/use-scope-subscriptions";

const cid = (label: string) =>
  label
    .replace(/[^a-z0-9]/gi, "")
    .toLowerCase()
    .padEnd(32, "0");

const P = cid("projectfloor");
const C = cid("channelfloor");
const T = "teamfloor";

function mockConvex(handlers: Record<string, (args: any) => any>): {
  query: (fn: any, args: any) => Promise<any>;
} {
  return {
    query: async (fn: any, args: any) => {
      const name = getFunctionName(fn);
      return handlers[name]?.(args);
    },
  };
}

beforeEach(() => {
  const s = useInboxStore.getState();
  s._setOutbox(null, null, null);
  s._setDispatch(null);
  s._setIDBWrite(null);
  useInboxStore.setState({
    currentUser: { _id: "u1" },
    teams: [{ _id: T }],
    projects: { [P]: { _id: P, workspace: `team:${T}` } },
    chatChannels: { [C]: { _id: C, team_id: T, workspace: `team:${T}` } },
    tasks: {},
    docs: {},
    plans: {},
    chatMessages: {},
    pending: {},
    syncMeta: {},
    syncLogScopeStamps: {},
    scopeMachine: {},
    scopeSubscriptions: initialScopeSubscriptionState(),
    scopeRevocations: {},
  } as any);
});

describe("floor-above-0 refill, machine single writer, and guards", () => {
  test("cold project with floor above 0 refills tasks, docs, plans before stamping cursor and stays backfilling on failure", async () => {
    const tId = cid("floorprojtask");
    const dId = cid("floorprojdoc");
    const plId = cid("floorprojplan");
    await catchUpScope(
      mockConvex({}),
      { scope_key: `project:${P}`, position: 12, floor: 5 },
      new Set(),
    );
    expect(
      useInboxStore.getState().syncMeta[scopeMetaKey(`project:${P}`)],
    ).toBeUndefined();
    expect(useInboxStore.getState().scopeMachine[`project:${P}`]?.state).toBe(
      "backfilling",
    );

    const okConvex = mockConvex({
      "taskWebList:webList": () => ({
        items: [
          {
            _id: tId,
            title: "Floor task",
            project_id: P,
            workspace: `team:${T}`,
          },
        ],
      }),
      "docs:webListPaginated": () => ({
        page: [
          {
            _id: dId,
            title: "Floor doc",
            project_id: P,
            workspace: `team:${T}`,
          },
        ],
        isDone: true,
        continueCursor: "",
      }),
      "plans:webList": () => [
        {
          _id: plId,
          title: "Floor plan",
          project_id: P,
          workspace: `team:${T}`,
        },
      ],
    });
    await catchUpScope(
      okConvex,
      { scope_key: `project:${P}`, position: 12, floor: 5 },
      new Set(),
    );
    const s = useInboxStore.getState() as any;
    expect(s.tasks[tId]?.title).toBe("Floor task");
    expect(s.docs[dId]?.title).toBe("Floor doc");
    expect(s.plans[plId]?.title).toBe("Floor plan");
    expect(s.syncMeta[scopeMetaKey(`project:${P}`)]?.cursor).toBe(12);
    expect(s.scopeMachine[`project:${P}`]?.state).toBe("live");
  });

  test("channel getRange returning resync: true refills messages via chat:listMessages before stamping cursor", async () => {
    const mId = cid("floorchanmsg");
    const convex = mockConvex({
      "syncLog:getRange": () => ({
        actions: [],
        nextFrom: 0,
        hasMore: false,
        resync: true,
      }),
      "chat:listMessages": () => ({
        messages: [
          {
            _id: mId,
            channel_id: C,
            content: "Refilled channel message",
            home_scope: `channel:${C}`,
          },
        ],
        has_more: false,
        next_cursor: null,
      }),
    });
    await catchUpScope(
      convex,
      { scope_key: `channel:${C}`, position: 9, floor: 0 },
      new Set(),
    );
    const s = useInboxStore.getState() as any;
    expect(s.chatMessages[mId]?.content).toBe("Refilled channel message");
    expect(s.syncMeta[scopeMetaKey(`channel:${C}`)]?.cursor).toBe(9);
    expect(s.scopeMachine[`channel:${C}`]?.state).toBe("live");
  });

  test("unauthenticated getHeads fails closed and never stamps syncLogScopeStamps", async () => {
    useInboxStore.setState({
      syncMeta: { [scopeMetaKey(`project:${P}`)]: { cursor: 4 } },
      syncLogScopeStamps: {},
    } as any);
    const convex = mockConvex({
      "syncLog:getHeads": () => ({
        h: [],
        v: 1,
        a: 0,
      }),
    });
    await catchUp(convex, undefined, { scopes: [`project:${P}`] });
    expect(
      useInboxStore.getState().syncLogScopeStamps[`project:${P}`],
    ).toBeUndefined();
  });

  test("an unauthenticated by-ID read preserves the row and range cursor", async () => {
    const scope = `project:${P}`;
    const task = cid("heldtask");
    useInboxStore.setState({
      tasks: { [task]: { _id: task, title: "Held", workspace: `team:${T}` } },
      syncMeta: { [scopeMetaKey(scope)]: { cursor: 1 } },
    } as any);
    let authenticated = false;
    const convex = mockConvex({
      "syncLog:getRange": () => ({
        actions: [
          { entity_type: "tasks", entity_id: task, position: 2, op: "delete" },
        ],
        nextFrom: 2,
        hasMore: false,
      }),
      "taskWebList:webGetByIds": () =>
        authenticated
          ? { status: "ok", items: [] }
          : { status: "unauthenticated" },
    });
    const head = { scope_key: scope, position: 2, floor: 0 };

    await expect(catchUpScope(convex, head, new Set())).rejects.toThrow(
      "No authorized tasks by-ID result",
    );
    expect(useInboxStore.getState().tasks[task]?.title).toBe("Held");
    expect(useInboxStore.getState().syncMeta[scopeMetaKey(scope)]?.cursor).toBe(
      1,
    );

    authenticated = true;
    await catchUpScope(convex, head, new Set());
    expect(useInboxStore.getState().tasks[task]).toBeUndefined();
    expect(useInboxStore.getState().syncMeta[scopeMetaKey(scope)]?.cursor).toBe(
      2,
    );
  });

  test("eviction, replicated revocation, team purge, and sweep all delete syncMeta cursor", () => {
    const p2 = cid("projmeta2");
    const p3 = cid("projmeta3");
    useInboxStore.setState({
      syncMeta: {
        [scopeMetaKey(`project:${P}`)]: { cursor: 5 },
        [scopeMetaKey(`project:${p2}`)]: { cursor: 6 },
        [scopeMetaKey(`project:${p3}`)]: { cursor: 8 },
        [scopeMetaKey(`dir:${T}`)]: { cursor: 7 },
      },
    } as any);
    useInboxStore.getState()._commitScopeEvict(new Set(["user:u1"]));
    expect(
      useInboxStore.getState().syncMeta[scopeMetaKey(`project:${P}`)],
    ).toBeUndefined();

    useInboxStore.setState({
      scopeMachine: {},
      syncMeta: {
        [scopeMetaKey(`project:${p2}`)]: { cursor: 6 },
        [scopeMetaKey(`project:${p3}`)]: { cursor: 8 },
        [scopeMetaKey(`dir:${T}`)]: { cursor: 7 },
      },
    } as any);
    useInboxStore
      .getState()
      ._commitReplicatedScopeRevocations({ [`project:${p2}`]: 100 });
    expect(
      useInboxStore.getState().syncMeta[scopeMetaKey(`project:${p2}`)],
    ).toBeUndefined();

    sweepAfterHeads(
      useInboxStore.getState(),
      [],
      [`project:${p3}`],
      "authenticated",
    );
    expect(
      useInboxStore.getState().syncMeta[scopeMetaKey(`project:${p3}`)],
    ).toBeUndefined();
    expect(useInboxStore.getState().scopeMachine[`project:${p3}`]?.state).toBe(
      "revoked",
    );

    useInboxStore.getState().purgeTeamScopeRows(T);
    expect(
      useInboxStore.getState().syncMeta[scopeMetaKey(`dir:${T}`)],
    ).toBeUndefined();
  });

  test("revocation gate memo invalidates on scopeMachine change and purge protects detail keys and unseeded outbox", () => {
    const sharedRev = {};
    const sharedSubs = { denied: {} };
    expect(
      activeRevokedScopes({
        scopeRevocations: sharedRev,
        scopeSubscriptions: sharedSubs,
        scopeMachine: {},
      }),
    ).toBeNull();
    const afterMachineRevoke = activeRevokedScopes({
      scopeRevocations: sharedRev,
      scopeSubscriptions: sharedSubs,
      scopeMachine: {
        [`project:${P}`]: {
          state: "revoked",
          cursor: null,
          appliedPosition: 0,
          tombstoned: true,
          denyUntil: 999_999,
        },
      },
    });
    expect(afterMachineRevoke?.has(`project:${P}`)).toBe(true);

    const dId = cid("dirtydoc");
    const tId = cid("dirtytask");
    const baseCollections = {
      docs: { [dId]: { _id: dId, workspace: `team:${T}`, project_id: P } },
      tasks: { [tId]: { _id: tId, workspace: `team:${T}`, project_id: P } },
    };
    expect(
      computePurgeSet(
        { ...baseCollections, _isOutboxProtectionReady: () => false },
        new Set(["user:u1"]),
      ),
    ).toEqual([]);
    expect(
      computePurgeSet(
        {
          ...baseCollections,
          _isOutboxProtectionReady: () => true,
          pending: {
            [`docDetails:${dId}:content`]: { type: "field", value: "x", ts: 1 },
          },
        },
        new Set(["user:u1"]),
        {
          protectedOutboxRows: new Set([`taskComments:${tId}`]),
        },
      ),
    ).toEqual([]);
  });
});

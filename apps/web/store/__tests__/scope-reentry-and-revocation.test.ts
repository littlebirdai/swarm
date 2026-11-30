import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { useInboxStore } from "../inboxStore";
import { resetSyncTransactionForTests } from "../syncTransaction";
import {
  extractScopeCandidates,
  initialScopeSubscriptionState,
} from "../scope-subscriptions";
import { applyUpdatesToStore } from "../sync-replication";
import { holdScopeViewTarget } from "../scope-view-targets";
import { pinDetailRows, resetDetailPins } from "../../lib/detail-rows";
import {
  catchUp,
  catchUpScope,
  scopeMetaKey,
} from "../../hooks/use-sync-change-feed";
import { scopeInputsSig } from "../../hooks/use-scope-subscriptions";

const cid = (label: string) =>
  label
    .replace(/[^a-z0-9]/gi, "")
    .toLowerCase()
    .padEnd(32, "0");

const P = cid("projectopen");
const T = "team1";

function heads(
  answer: (scopes: string[]) => any,
  rangeAnswer?: (args: any) => any,
  byIdsAnswer?: (name: string, args: any) => any,
) {
  const ranges: any[] = [];
  return {
    ranges,
    query: async (fn: any, args: any) => {
      const name = getFunctionName(fn);
      if (name === "syncLog:getHeads") return answer(args.scopes ?? []);
      if (name === "syncLog:getRange") {
        ranges.push(args);
        if (rangeAnswer) return rangeAnswer(args);
        return { actions: [], nextFrom: args.from, hasMore: false };
      }
      if (byIdsAnswer) return byIdsAnswer(name, args);
      throw new Error(`unexpected query ${name}`);
    },
  };
}

beforeEach(() => {
  resetDetailPins();
  useInboxStore.getState()._setOutbox(null, null, null);
  useInboxStore.getState()._setDispatch(null);
  useInboxStore.setState({
    currentUser: { _id: "u1" },
    teams: [{ _id: T }],
    projects: { [P]: { _id: P, workspace: `team:${T}` } },
    clientState: { ui: { sidebar_pins: [] } } as any,
    clientStateInitialized: true,
    recentVisits: [],
    tabs: [],
    activeTabId: null,
    tasks: {},
    docs: {},
    docDetails: {},
    taskComments: {},
    plans: {},
    chatMessages: {},
    pending: {},
    syncMeta: {},
    syncLogScopeStamps: {},
    syncLogLag: {},
    syncLogFloorEpoch: 0,
    crawlResets: {},
    syncRole: "host",
    scopeSubscriptions: initialScopeSubscriptionState(),
    scopeMachine: {},
    scopeViewTargets: {},
  } as any);
});

afterEach(() => {
  resetDetailPins();
  resetSyncTransactionForTests();
});

describe("view targets set by a screen", () => {
  test("a project screen adds its scope and removes it on leave", () => {
    const s = useInboxStore.getState();
    s.setScopeViewTargets("screen-a", [{ kind: "project", id: P }]);
    expect(
      extractScopeCandidates(useInboxStore.getState(), 1000).view,
    ).toContain(`project:${P}`);
    const added = useInboxStore.getState().reconcileScopeSubscriptions(1000);
    expect(added.addedScopes).toContain(`project:${P}`);
    useInboxStore.getState().setScopeViewTargets("screen-a", []);
    expect(useInboxStore.getState().scopeViewTargets).toEqual({});
    expect(
      extractScopeCandidates(useInboxStore.getState(), 2000).view,
    ).not.toContain(`project:${P}`);
  });

  test("a task screen follows the task's home scope and the inputs signature moves", () => {
    const tId = cid("taskinproject");
    useInboxStore.setState({
      tasks: {
        [tId]: {
          _id: tId,
          short_id: "ct-7",
          workspace: `team:${T}`,
          project_id: P,
        },
      },
    } as any);
    const before = scopeInputsSig(useInboxStore.getState());
    useInboxStore
      .getState()
      .setScopeViewTargets("screen-t", [{ kind: "task", id: "ct-7" }]);
    expect(scopeInputsSig(useInboxStore.getState())).not.toBe(before);
    expect(extractScopeCandidates(useInboxStore.getState(), 1000).view).toEqual(
      [`project:${P}`],
    );
  });

  test("the owner map is capped", () => {
    for (let i = 0; i < 40; i++)
      useInboxStore
        .getState()
        .setScopeViewTargets(`screen-${i}`, [{ kind: "channel", id: `c${i}` }]);
    const owners = Object.keys(useInboxStore.getState().scopeViewTargets);
    expect(owners.length).toBe(16);
    expect(owners).toContain("screen-39");
    expect(owners).not.toContain("screen-0");
  });
});

describe("view target owners", () => {
  test("a repeated call promotes its owner so the cap drops an older one", () => {
    const set = useInboxStore.getState().setScopeViewTargets;
    set("bottom", [{ kind: "project", id: P }]);
    for (let i = 0; i < 15; i++)
      set(`pushed-${i}`, [{ kind: "channel", id: `c${i}` }]);
    set("bottom", [{ kind: "project", id: P }]);
    set("pushed-new", [{ kind: "channel", id: "cnew" }]);
    const owners = Object.keys(useInboxStore.getState().scopeViewTargets);
    expect(owners).toContain("bottom");
    expect(owners).not.toContain("pushed-0");
    expect(owners.length).toBe(16);
  });

  test("a held target lasts until its release", () => {
    const release = holdScopeViewTarget("focused", "project", P);
    expect(useInboxStore.getState().scopeViewTargets.focused).toEqual([
      { kind: "project", id: P },
    ]);
    release();
    expect(useInboxStore.getState().scopeViewTargets).toEqual({});
    expect(holdScopeViewTarget("none", "project", undefined)).toBeFunction();
    expect(useInboxStore.getState().scopeViewTargets).toEqual({});
  });
});

describe("heads answers", () => {
  test("an unauthenticated heads answer revokes nothing", async () => {
    const tId = cid("projecttask");
    useInboxStore.setState({
      tasks: { [tId]: { _id: tId, workspace: `team:${T}`, project_id: P } },
      syncMeta: { [scopeMetaKey(`project:${P}`)]: { cursor: 4 } },
    } as any);
    await catchUp(
      heads(() => ({ heads: [], authenticated: false })),
      undefined,
      { scopes: [`project:${P}`] },
    );
    await catchUp(
      heads(() => ({ heads: [] })),
      undefined,
      { scopes: [`project:${P}`] },
    );
    const s = useInboxStore.getState() as any;
    expect(s.tasks[tId]).toBeDefined();
    expect(s.scopeSubscriptions.denied[`project:${P}`]).toBeUndefined();
    expect(s.syncMeta[scopeMetaKey(`project:${P}`)]?.cursor).toBe(4);
  });

  test("an authenticated answer that omits a scope revokes it", async () => {
    const tId = cid("projecttask2");
    useInboxStore.setState({
      tasks: { [tId]: { _id: tId, workspace: `team:${T}`, project_id: P } },
      syncMeta: { [scopeMetaKey(`project:${P}`)]: { cursor: 4 } },
    } as any);
    await catchUp(
      heads(() => ({ heads: [], authenticated: true })),
      undefined,
      { scopes: [`project:${P}`] },
    );
    const s = useInboxStore.getState() as any;
    expect(s.tasks[tId]).toBeUndefined();
    expect(s.pending[`tasks:${tId}`]).toMatchObject({ type: "exclude" });
    expect(s.scopeSubscriptions.denied[`project:${P}`]).toBeDefined();
  });
});

describe("a scope with no cursor", () => {
  test("an evicted project that opens again refills its rows before its stamp", async () => {
    const tId = cid("evictedtask");
    useInboxStore.setState({
      tasks: { [tId]: { _id: tId, workspace: `team:${T}`, project_id: P } },
      syncMeta: {
        [scopeMetaKey(`project:${P}`)]: { cursor: 5 },
        [scopeMetaKey(`dir:${T}`)]: { cursor: 9 },
        [`tasks:v3:${JSON.stringify({ workspace: "team", team_id: T })}`]: {
          cursor: 100,
          backfilledAt: 100,
        },
      },
    } as any);
    useInboxStore
      .getState()
      .setScopeViewTargets("screen-p", [{ kind: "project", id: P }]);
    useInboxStore.getState().reconcileScopeSubscriptions(1000);
    useInboxStore.getState().setScopeViewTargets("screen-p", []);
    useInboxStore.getState().reconcileScopeSubscriptions(2000);
    const evicted = useInboxStore
      .getState()
      .reconcileScopeSubscriptions(200_000);
    expect(evicted.removedScopes).toContain(`project:${P}`);
    expect(useInboxStore.getState().tasks[tId]).toBeUndefined();
    expect(
      useInboxStore.getState().syncMeta[scopeMetaKey(`project:${P}`)],
    ).toBeUndefined();

    useInboxStore
      .getState()
      .setScopeViewTargets("screen-p", [{ kind: "project", id: P }]);
    useInboxStore.getState().reconcileScopeSubscriptions(210_000);
    const epochBefore = useInboxStore.getState().syncLogFloorEpoch;
    const order: string[] = [];
    const off = useInboxStore.subscribe((next, prev) => {
      if (next.syncLogFloorEpoch !== prev.syncLogFloorEpoch)
        order.push("recut");
      if (
        next.syncMeta[scopeMetaKey(`project:${P}`)]?.cursor !== undefined &&
        prev.syncMeta[scopeMetaKey(`project:${P}`)]?.cursor === undefined
      )
        order.push("cursor");
      if (
        next.syncLogScopeStamps[`project:${P}`] !== undefined &&
        prev.syncLogScopeStamps[`project:${P}`] === undefined
      )
        order.push("stamp");
    });
    const convex = heads(
      (scopes) => ({
        a: 1,
        heads: scopes.map((scope_key) => ({
          scope_key,
          position: scope_key === `project:${P}` ? 12 : 9,
          floor: 0,
        })),
      }),
      (args) =>
        args.scope_key === `project:${P}`
          ? {
              actions: [
                {
                  position: 12,
                  entity_type: "tasks",
                  entity_id: tId,
                  op: "upsert",
                  full: true,
                  patch: {
                    title: "Refilled after eviction",
                    workspace: `team:${T}`,
                    project_id: P,
                  },
                },
              ],
              nextFrom: 12,
              hasMore: false,
            }
          : { actions: [], nextFrom: args.from, hasMore: false },
      (name) =>
        name === "taskWebList:webGetByIds"
          ? {
              items: [
                {
                  _id: tId,
                  title: "Refilled after eviction",
                  workspace: `team:${T}`,
                  project_id: P,
                  home_scope: `project:${P}`,
                },
              ],
            }
          : { items: [] },
    );
    await catchUp(convex);
    off();
    const s = useInboxStore.getState() as any;
    expect(convex.ranges).toContainEqual({
      scope_key: `project:${P}`,
      from: 0,
      limit: 500,
      cargo: true,
    });
    expect(s.tasks[tId]?.title).toBe("Refilled after eviction");
    expect(s.scopeMachine[`project:${P}`]?.state).toBe("live");
    expect(s.syncLogFloorEpoch).toBe(epochBefore + 1);
    expect(order).toEqual(["recut", "cursor", "stamp"]);
    expect(s.syncMeta[scopeMetaKey(`project:${P}`)].cursor).toBe(12);
    expect(s.syncMeta[scopeMetaKey(`dir:${T}`)].cursor).toBe(9);
    expect(
      s.syncMeta[
        `tasks:v3:${JSON.stringify({ workspace: "team", team_id: T })}`
      ],
    ).toBeUndefined();
  });

  test("one scope caught up on its own with no cursor fetches getRange from 0 and recuts floors", async () => {
    const order: string[] = [];
    const off = useInboxStore.subscribe((next, prev) => {
      if (next.syncLogFloorEpoch !== prev.syncLogFloorEpoch)
        order.push("recut");
      if (
        next.syncMeta[scopeMetaKey(`project:${P}`)]?.cursor !== undefined &&
        prev.syncMeta[scopeMetaKey(`project:${P}`)]?.cursor === undefined
      )
        order.push("cursor");
    });
    const convex = heads(
      () => ({ a: 1, heads: [] }),
      () => ({ actions: [], nextFrom: 6, hasMore: false }),
    );
    await catchUpScope(
      convex,
      { scope_key: `project:${P}`, position: 6, floor: 0 },
      new Set(),
    );
    off();
    expect(convex.ranges).toContainEqual({
      scope_key: `project:${P}`,
      from: 0,
      limit: 500,
      cargo: true,
    });
    expect(order).toEqual(["recut", "cursor"]);
    const s = useInboxStore.getState() as any;
    expect(s.syncMeta[scopeMetaKey(`project:${P}`)].cursor).toBe(6);
    expect(s.syncLogFloorEpoch).toBe(1);
  });

  test("a team scope with no cursor drops the team's crawl watermarks and fetches from 0", async () => {
    const crawlKey = `tasks:v3:${JSON.stringify({ workspace: "team", team_id: T })}`;
    useInboxStore.setState({
      syncMeta: {
        [scopeMetaKey("user:u1")]: { cursor: 3 },
        [crawlKey]: { cursor: 100, backfilledAt: 100 },
      },
    } as any);
    const convex = heads(
      (scopes) => ({
        a: 1,
        heads: scopes.map((scope_key) => ({
          scope_key,
          position: 3,
          floor: 0,
        })),
      }),
      (args) => ({ actions: [], nextFrom: 3, hasMore: false }),
    );
    await catchUp(convex, undefined, { scopes: ["user:u1", `dir:${T}`] });
    const s = useInboxStore.getState() as any;
    expect(convex.ranges).toEqual([
      { scope_key: `dir:${T}`, from: 0, limit: 500, cargo: true },
    ]);
    expect(s.syncMeta[crawlKey]).toBeUndefined();
    expect(s.syncMeta[scopeMetaKey(`dir:${T}`)].cursor).toBe(3);
  });

  test("evict project and channel, edit and delete rows server-side, reopen, and converge to server", async () => {
    const chId = cid("channelopen");
    const editedTask = cid("taskedited");
    const uneditedTask = cid("taskunedited");
    const survivingDeletedTask = cid("tasksurvivingdel");
    const editedDoc = cid("docedited");
    const editedMsg = cid("msgedited");
    useInboxStore.setState({
      chatChannels: {
        [chId]: { _id: chId, team_id: T, workspace: `team:${T}` },
      },
      tasks: {
        [editedTask]: {
          _id: editedTask,
          title: "Old title",
          workspace: `team:${T}`,
          project_id: P,
        },
        [uneditedTask]: {
          _id: uneditedTask,
          title: "Stable task",
          workspace: `team:${T}`,
          project_id: P,
        },
        [survivingDeletedTask]: {
          _id: survivingDeletedTask,
          title: "Survived eviction then deleted on server",
          workspace: `team:${T}`,
          project_id: P,
        },
      },
      docs: {
        [editedDoc]: {
          _id: editedDoc,
          title: "Old doc",
          workspace: `team:${T}`,
          project_id: P,
        },
      },
      chatMessages: {
        [editedMsg]: {
          _id: editedMsg,
          channel_id: chId,
          content: "Old msg",
          home_scope: `channel:${chId}`,
        },
      },
      syncMeta: {
        [scopeMetaKey(`project:${P}`)]: { cursor: 2 },
        [scopeMetaKey(`channel:${chId}`)]: { cursor: 2 },
        [scopeMetaKey(`dir:${T}`)]: { cursor: 2 },
        [scopeMetaKey("user:u1")]: { cursor: 2 },
      },
    } as any);

    const releasePin = pinDetailRows("taskComments", [survivingDeletedTask]);
    try {
      useInboxStore.getState().setScopeViewTargets("screen-conv", [
        { kind: "project", id: P },
        { kind: "channel", id: chId },
      ]);
      useInboxStore.getState().reconcileScopeSubscriptions(1_000);
      useInboxStore.getState().setScopeViewTargets("screen-conv", []);
      useInboxStore.getState().reconcileScopeSubscriptions(2_000);
      const evicted = useInboxStore
        .getState()
        .reconcileScopeSubscriptions(200_000);
      expect(evicted.removedScopes).toContain(`project:${P}`);
      expect(evicted.removedScopes).toContain(`channel:${chId}`);
      expect(useInboxStore.getState().tasks[editedTask]).toBeUndefined();
      expect(useInboxStore.getState().tasks[uneditedTask]).toBeUndefined();
      expect(
        useInboxStore.getState().tasks[survivingDeletedTask],
      ).toBeDefined();
      expect(useInboxStore.getState().chatMessages[editedMsg]).toBeUndefined();
      expect(useInboxStore.getState().scopeMachine[`project:${P}`]?.state).toBe(
        "evicted",
      );
      expect(
        useInboxStore.getState().scopeMachine[`channel:${chId}`]?.state,
      ).toBe("evicted");

      useInboxStore.getState().setScopeViewTargets("screen-conv", [
        { kind: "project", id: P },
        { kind: "channel", id: chId },
      ]);
      useInboxStore.getState().reconcileScopeSubscriptions(210_000);
      expect(useInboxStore.getState().scopeMachine[`project:${P}`]?.state).toBe(
        "resubscribing",
      );
      expect(
        useInboxStore.getState().scopeMachine[`channel:${chId}`]?.state,
      ).toBe("resubscribing");

      const convex = heads(
        (scopes) => ({
          a: 1,
          heads: scopes.map((scope_key) => ({
            scope_key,
            position:
              scope_key === `project:${P}`
                ? 10
                : scope_key === `channel:${chId}`
                  ? 7
                  : 2,
            floor: scope_key === `channel:${chId}` ? 3 : 0,
          })),
        }),
        (args) => {
          if (args.scope_key === `project:${P}`) {
            return {
              actions: [
                {
                  position: 1,
                  entity_type: "tasks",
                  entity_id: uneditedTask,
                  op: "upsert",
                },
                {
                  position: 8,
                  entity_type: "tasks",
                  entity_id: editedTask,
                  op: "upsert",
                  full: true,
                  patch: {
                    title: "New server title",
                    workspace: `team:${T}`,
                    project_id: P,
                  },
                },
                {
                  position: 9,
                  entity_type: "tasks",
                  entity_id: survivingDeletedTask,
                  op: "delete",
                },
                {
                  position: 10,
                  entity_type: "docs",
                  entity_id: editedDoc,
                  op: "upsert",
                  full: true,
                  patch: {
                    title: "New server doc",
                    workspace: `team:${T}`,
                    project_id: P,
                  },
                },
              ],
              nextFrom: 10,
              hasMore: false,
            };
          }
          return { actions: [], nextFrom: args.from, hasMore: false };
        },
        (name, args) => {
          if (name === "taskWebList:webGetByIds") {
            const ids: string[] = args.ids ?? [];
            const items: any[] = [];
            if (ids.includes(editedTask)) {
              items.push({
                _id: editedTask,
                title: "New server title",
                workspace: `team:${T}`,
                project_id: P,
                home_scope: `project:${P}`,
              });
            }
            if (ids.includes(uneditedTask)) {
              items.push({
                _id: uneditedTask,
                title: "Stable task",
                workspace: `team:${T}`,
                project_id: P,
                home_scope: `project:${P}`,
              });
            }
            return { items };
          }
          if (name === "docs:webGetByIds") {
            return {
              docs: [
                {
                  _id: editedDoc,
                  title: "New server doc",
                  workspace: `team:${T}`,
                  project_id: P,
                  home_scope: `project:${P}`,
                },
              ],
            };
          }
          if (name === "chat:listMessages") {
            return {
              messages: [
                {
                  _id: editedMsg,
                  channel_id: chId,
                  content: "New server msg",
                  home_scope: `channel:${chId}`,
                },
              ],
              has_more: false,
              next_cursor: null,
            };
          }
          return { items: [], docs: [] };
        },
      );

      await catchUp(convex);
      const final = useInboxStore.getState() as any;
      expect(final.tasks[editedTask]?.title).toBe("New server title");
      expect(final.tasks[uneditedTask]?.title).toBe("Stable task");
      expect(final.tasks[survivingDeletedTask]).toBeUndefined();
      expect(final.docs[editedDoc]?.title).toBe("New server doc");
      expect(final.chatMessages[editedMsg]?.content).toBe("New server msg");
      expect(final.syncMeta[scopeMetaKey(`project:${P}`)]?.cursor).toBe(10);
      expect(final.syncMeta[scopeMetaKey(`channel:${chId}`)]?.cursor).toBe(7);
      expect(final.scopeMachine[`project:${P}`]?.state).toBe("live");
      expect(final.scopeMachine[`channel:${chId}`]?.state).toBe("live");
    } finally {
      releasePin();
    }
  });
});

describe("team revocation", () => {
  test("removes the team's project rows, their details and projects, even when pinned", () => {
    const tDir = cid("tdir");
    const tProj = cid("tproj");
    const dProj = cid("dproj");
    const tMine = cid("tmine");
    useInboxStore.setState({
      tasks: {
        [tDir]: { _id: tDir, workspace: `team:${T}` },
        [tProj]: { _id: tProj, workspace: `team:${T}`, project_id: P },
        [tMine]: { _id: tMine, workspace: "user:u1" },
      },
      taskComments: { [tProj]: { _id: tProj, comments: [] } },
      docs: { [dProj]: { _id: dProj, workspace: `team:${T}`, project_id: P } },
      docDetails: { [dProj]: { _id: dProj, content: "secret" } },
      projects: { [P]: { _id: P, workspace: `team:${T}` } },
    } as any);
    const release = pinDetailRows("docDetails", [dProj]);
    const releaseThread = pinDetailRows("taskComments", [tProj]);
    useInboxStore.getState().revokeTeamScope(T);
    release();
    releaseThread();
    const s = useInboxStore.getState() as any;
    expect(s.tasks[tDir]).toBeUndefined();
    expect(s.tasks[tProj]).toBeUndefined();
    expect(s.tasks[tMine]).toBeDefined();
    expect(s.taskComments[tProj]).toBeUndefined();
    expect(s.docs[dProj]).toBeUndefined();
    expect(s.docDetails[dProj]).toBeUndefined();
    expect(s.projects[P]).toBeUndefined();
    expect(s.pending[`tasks:${tProj}`]).toMatchObject({
      type: "exclude",
      scope: `dir:${T}`,
    });
    expect(s.scopeSubscriptions.denied[`dir:${T}`]).toBeDefined();
  });

  test("removes a team doc detail with no list row and the team's chat messages", () => {
    const dOrphan = cid("dorphan");
    const dMine = cid("dmine");
    const mTeam = cid("mteam");
    const mOther = cid("mother");
    useInboxStore.setState({
      docs: {},
      docDetails: {
        [dOrphan]: { _id: dOrphan, workspace: `team:${T}`, content: "secret" },
        [dMine]: { _id: dMine, workspace: "user:u1", content: "mine" },
      },
      chatMessages: {
        [mTeam]: { _id: mTeam, team_id: T, channel_id: "c1" },
        [mOther]: { _id: mOther, team_id: "team2", channel_id: "c2" },
      },
    } as any);
    const release = pinDetailRows("docDetails", [dOrphan]);
    useInboxStore.getState().revokeTeamScope(T);
    release();
    const s = useInboxStore.getState() as any;
    expect(s.docDetails[dOrphan]).toBeUndefined();
    expect(s.docDetails[dMine]).toBeDefined();
    expect(s.pending[`docs:${dOrphan}`]).toMatchObject({ type: "exclude" });
    expect(s.chatMessages[mTeam]).toBeUndefined();
    expect(s.chatMessages[mOther]).toBeDefined();
  });

  test("a follower drops a pinned detail row when its parent row is removed", () => {
    const tId = cid("tfollower");
    const dId = cid("dfollower");
    const tKept = cid("tkept");
    useInboxStore.setState({
      syncRole: "follower",
      tasks: {
        [tId]: { _id: tId, workspace: `team:${T}` },
        [tKept]: { _id: tKept, workspace: `team:${T}` },
      },
      taskComments: {
        [tId]: { _id: tId, comments: [] },
        [tKept]: { _id: tKept, comments: [] },
      },
      docs: { [dId]: { _id: dId, workspace: `team:${T}` } },
      docDetails: { [dId]: { _id: dId, content: "secret" } },
    } as any);
    const release = pinDetailRows("docDetails", [dId]);
    const releaseThreads = pinDetailRows("taskComments", [tId, tKept]);
    applyUpdatesToStore([
      { key: "docDetails", removes: [dId] },
      { key: "taskComments", removes: [tId, tKept] },
      { key: "docs", removes: [dId] },
      { key: "tasks", removes: [tId] },
    ]);
    release();
    releaseThreads();
    const s = useInboxStore.getState() as any;
    expect(s.docs[dId]).toBeUndefined();
    expect(s.docDetails[dId]).toBeUndefined();
    expect(s.taskComments[tId]).toBeUndefined();
    expect(s.taskComments[tKept]).toBeDefined();
  });
});

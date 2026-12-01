import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { resetSyncTransactionForTests } from "../syncTransaction";
import {
  extractScopeCandidates,
  initialScopeSubscriptionState,
} from "../scope-subscriptions";
import { holdScopeViewTarget } from "../scope-view-targets";
import { scopeInputsSig } from "../../hooks/use-scope-subscriptions";

const cid = (label: string) =>
  label
    .replace(/[^a-z0-9]/gi, "")
    .toLowerCase()
    .padEnd(32, "0");

const P = cid("projectopen");
const T = "team1";

beforeEach(() => {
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

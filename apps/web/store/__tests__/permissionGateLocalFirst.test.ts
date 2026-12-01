import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { submitApprovalAnswer } from "../approval-card-actions";

const CONV = "jx7conv00000000000000000000000aa";
const P1 = "jx7perm00000000000000000000000p1";
const P2 = "jx7perm00000000000000000000000p2";
const RUN = "jx7run000000000000000000000000r1";

const digest = (id: string) => `sha256:${id.padEnd(64, "0").slice(-64)}`;
const perm = (id: string) => ({
  _id: id,
  prompt_digest: digest(id),
  conversation_id: CONV,
  tool_name: "Bash",
  kind: "permission",
  status: "pending",
  created_at: Date.now(),
});
const run = (status: string) => ({ _id: RUN, workflow_id: "wf", status });
// The feeder's options: each push is the complete pending set for CONV.
const permOpts = {
  pruneAbsentScope: (row: any) => row?.conversation_id === CONV,
};

describe("permission and gate answers are local-first", () => {
  const owner = {};
  let calls: Array<{ action: string; args: any[] }>;

  beforeEach(() => {
    calls = [];
    useInboxStore.setState({
      pendingPermissions: {},
      workflowRuns: {},
      questionResolutions: {},
      pending: {},
    } as any);
    useInboxStore.getState()._setDispatch(
      async (action: string, args: any[]) => {
        calls.push({ action, args });
        return null;
      },
      { owner },
    );
  });

  afterEach(() => {
    useInboxStore.getState()._clearDispatch(owner);
  });

  it("marks the card pending on the press and drops it on the server receipt", () => {
    const store = useInboxStore.getState();
    store.syncTable(
      "pendingPermissions",
      [perm(P1), perm(P2)],
      permOpts as any,
    );
    expect(
      submitApprovalAnswer(useInboxStore.getState(), P1, { type: "allow" }),
    ).toBe(true);
    expect(
      useInboxStore.getState().pendingPermissions[P1]?.answer_pending,
    ).toBe(true);
    expect(
      submitApprovalAnswer(useInboxStore.getState(), P1, { type: "allow" }),
    ).toBe(false);
    expect(calls).toEqual([
      {
        action: "answerApprovalCard",
        args: [P1, { type: "allow" }, false, digest(P1)],
      },
    ]);
    store.finishApprovalCard(P1, true);
    expect(useInboxStore.getState().pendingPermissions[P1]).toBeUndefined();
    expect(useInboxStore.getState().pendingPermissions[P2]).toBeTruthy();
  });

  it("carries a denial's reason and a remembered allow to the server", () => {
    const store = useInboxStore.getState();
    store.syncTable(
      "pendingPermissions",
      [perm(P1), perm(P2)],
      permOpts as any,
    );
    submitApprovalAnswer(useInboxStore.getState(), P1, {
      type: "deny",
      message: "run one file",
    });
    submitApprovalAnswer(useInboxStore.getState(), P2, { type: "allow" }, true);
    expect(calls).toEqual([
      {
        action: "answerApprovalCard",
        args: [
          P1,
          { type: "deny", message: "run one file" },
          false,
          digest(P1),
        ],
      },
      {
        action: "answerApprovalCard",
        args: [P2, { type: "allow" }, true, digest(P2)],
      },
    ]);
  });

  it("leaves siblings to the server's policy recheck for a remembered allow", () => {
    const P3 = "jx7perm00000000000000000000000p3";
    const store = useInboxStore.getState();
    store.syncTable(
      "pendingPermissions",
      [perm(P1), perm(P2), perm(P3)],
      permOpts as any,
    );
    submitApprovalAnswer(useInboxStore.getState(), P1, { type: "allow" }, true);
    store.finishApprovalCard(P1, true);
    expect(useInboxStore.getState().pendingPermissions[P2]).toBeTruthy();
    expect(useInboxStore.getState().pendingPermissions[P3]).toBeTruthy();
    store.syncTable("pendingPermissions", [perm(P3)], permOpts as any);
    expect(useInboxStore.getState().pendingPermissions[P2]).toBeUndefined();
    expect(useInboxStore.getState().pendingPermissions[P3]).toBeTruthy();
    expect(calls).toHaveLength(1);
  });

  it("a denial settles the addressed card and leaves the session's other card", () => {
    const store = useInboxStore.getState();
    store.syncTable(
      "pendingPermissions",
      [perm(P1), perm(P2)],
      permOpts as any,
    );
    submitApprovalAnswer(useInboxStore.getState(), P1, {
      type: "deny",
      message: "not now",
    });
    store.finishApprovalCard(P1, true);
    expect(useInboxStore.getState().pendingPermissions[P1]).toBeUndefined();
    expect(useInboxStore.getState().pendingPermissions[P2]).toBeTruthy();
  });

  it("keeps the card in flight when a stale pending push arrives", () => {
    const store = useInboxStore.getState();
    store.syncTable("pendingPermissions", [perm(P1)], permOpts as any);
    submitApprovalAnswer(useInboxStore.getState(), P1, { type: "deny" });
    store.syncTable("pendingPermissions", [perm(P1)], permOpts as any);
    expect(
      useInboxStore.getState().pendingPermissions[P1]?.answer_pending,
    ).toBe(true);
    expect(
      submitApprovalAnswer(useInboxStore.getState(), P1, { type: "deny" }),
    ).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("marks the session's question resolved only when the last request settles", () => {
    const store = useInboxStore.getState();
    store.syncTable(
      "pendingPermissions",
      [perm(P1), perm(P2)],
      permOpts as any,
    );
    submitApprovalAnswer(useInboxStore.getState(), P1, { type: "allow" });
    store.finishApprovalCard(P1, true);
    expect(useInboxStore.getState().questionResolutions[CONV]).toBeUndefined();
    submitApprovalAnswer(useInboxStore.getState(), P2, { type: "allow" });
    expect(useInboxStore.getState().questionResolutions[CONV]).toBeUndefined();
    store.finishApprovalCard(P2, true);
    expect(useInboxStore.getState().questionResolutions[CONV]).toBeTruthy();
  });

  it("flips a paused run to running on the press and dispatches respondToGate", () => {
    useInboxStore
      .getState()
      .syncTable("workflowRuns", [run("paused")], { isDelta: true } as any);
    useInboxStore.getState().respondToGate(RUN, "A");
    expect((useInboxStore.getState() as any).workflowRuns[RUN].status).toBe(
      "running",
    );
    expect(calls.map((c) => [c.action, c.args])).toEqual([
      ["respondToGate", [RUN, "A"]],
    ]);
  });

  it("holds running over a stale paused push, then follows the server once it agrees", () => {
    useInboxStore
      .getState()
      .syncTable("workflowRuns", [run("paused")], { isDelta: true } as any);
    useInboxStore.getState().respondToGate(RUN, "A");
    useInboxStore
      .getState()
      .syncTable("workflowRuns", [run("paused")], { isDelta: true } as any);
    expect((useInboxStore.getState() as any).workflowRuns[RUN].status).toBe(
      "running",
    );
    useInboxStore
      .getState()
      .syncTable("workflowRuns", [run("running")], { isDelta: true } as any);
    useInboxStore
      .getState()
      .syncTable("workflowRuns", [run("completed")], { isDelta: true } as any);
    expect((useInboxStore.getState() as any).workflowRuns[RUN].status).toBe(
      "completed",
    );
  });
});

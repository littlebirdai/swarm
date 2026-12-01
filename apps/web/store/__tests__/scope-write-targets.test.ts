import { expect, test } from "bun:test";
import { RowRemovedError } from "@platform/engine";
import { __createInboxStoreForTests } from "../inboxStore";
import {
  markRemoved,
  removedRowsWindowId,
  type RemovedRows,
} from "../removed-rows";

type State = ReturnType<
  ReturnType<typeof __createInboxStoreForTests>["getState"]
>;
const doc = "a".repeat(32);
const parent = "b".repeat(32);
const task = "c".repeat(32);
const child = "d".repeat(32);
const plan = "e".repeat(32);
const project = "f".repeat(32);

const cases: [string, string, (state: State) => unknown][] = [
  ["moveDoc", `docs:${doc}`, (s) => s.moveDoc(doc, parent)],
  ["moveDoc destination", `docs:${parent}`, (s) => s.moveDoc(doc, parent)],
  ["pinDoc", `docs:${doc}`, (s) => s.pinDoc(doc, true)],
  ["archiveDoc", `docs:${doc}`, (s) => s.archiveDoc(doc)],
  ["restoreArchivedDoc", `docs:${doc}`, (s) => s.restoreArchivedDoc(doc)],
  ["promoteDocToPlan", `docs:${doc}`, (s) => s.promoteDocToPlan(doc)],
  [
    "assignTaskToAgent",
    `tasks:${task}`,
    (s) => s.assignTaskToAgent("ct-1", "claude_code"),
  ],
  [
    "ensurePlanDoc by short ID",
    `plans:${plan}`,
    (s) => s.ensurePlanDoc("pl-1"),
  ],
  ["ensurePlanDoc by row ID", `plans:${plan}`, (s) => s.ensurePlanDoc(plan)],
  [
    "removeBlocker alternate form",
    `tasks:${child}`,
    (s) => s.removeBlocker("ct-1", "ct-9", ["ct-2"]),
  ],
  [
    "updateTask cascade child",
    `tasks:${child}`,
    (s) =>
      s.updateTask("ct-1", { status: "done", subtask_resolution: "cascade" }),
  ],
  [
    "postProjectUpdate",
    `projects:${project}`,
    (s) =>
      s.postProjectUpdate(project, { client_key: "update", body: "Update" }),
  ],
  [
    "addProjectSource",
    `projects:${project}`,
    (s) =>
      s.addProjectSource(
        project,
        { event: "event", title: "Source" },
        "source",
      ),
  ],
  ["liveSendOps", `docs:${doc}`, (s) => s.liveSendOps(doc, "main", [])],
  ["applyLiveOps", `docs:${doc}`, (s) => s.applyLiveOps(doc, "main", [])],
  ["liveDraft", `docs:${doc}`, (s) => s.liveDraft(doc, "start")],
  ["liveCheckpoint", `docs:${doc}`, (s) => s.liveCheckpoint(doc)],
  [
    "liveSetEditAccess",
    `docs:${doc}`,
    (s) => s.liveSetEditAccess(doc, "team", []),
  ],
  ["liveAskToEdit", `docs:${doc}`, (s) => s.liveAskToEdit(doc)],
  ["startLineCause", `tasks:${task}`, (s) => s.startLineCause(task)],
  ["mergeProblem", `tasks:${child}`, (s) => s.mergeProblem("ct-1", "ct-2")],
  ["trialRerun", `tasks:${task}`, (s) => s.trialRerun(task)],
  ["trialClose", `tasks:${task}`, (s) => s.trialClose(task)],
  ["trialReask", `tasks:${task}`, (s) => s.trialReask(task)],
  [
    "editExpectations",
    `projects:${project}`,
    (s) =>
      s.editExpectations(project, { op: "edit", id: "line", text: "Updated" }),
  ],
  [
    "resolveExpectationProposal",
    `projects:${project}`,
    (s) => s.resolveExpectationProposal(project, "proposal", "drop"),
  ],
  [
    "addInitiativeProject",
    `projects:${project}`,
    (s) => s.addInitiativeProject("initiative", project),
  ],
  ["setOpsGroupTask", `tasks:${task}`, (s) => s.setOpsGroupTask("group", task)],
  [
    "setOpsSourceProject",
    `projects:${project}`,
    (s) => s.setOpsSourceProject("source", project),
  ],
  [
    "startShip",
    `tasks:${task}`,
    (s) => s.startShip({ kind: "task", id: task }, "request"),
  ],
  [
    "addPageComment",
    `docs:${doc}`,
    (s) =>
      s.addPageComment({
        artifactId: doc,
        text: "Comment",
        clientId: "comment",
      }),
  ],
  [
    "resolvePageComment",
    `docs:${doc}`,
    (s) => s.resolvePageComment(doc, "comment", true),
  ],
];

test.each(cases)(
  "%s refuses a removed target before mutating or dispatching",
  async (_, target, write) => {
    const store = __createInboxStoreForTests();
    const removedRows: RemovedRows = {};
    const id = target.slice(target.indexOf(":") + 1);
    markRemoved(
      removedRows,
      removedRowsWindowId(),
      target,
      {
        _id: id,
        ...(id === plan ? { short_id: "pl-1" } : {}),
        ...(id === task ? { short_id: "ct-1" } : {}),
        ...(id === child ? { short_id: "ct-2", parent_id: task } : {}),
      },
      "project:scope",
      1,
    );
    if (id === child)
      store.getState().syncTable("tasks", [{ _id: task, short_id: "ct-1" }]);
    store.setState({ removedRows });
    let sends = 0;
    store.getState()._setDispatch(async () => {
      sends++;
      return null;
    });
    const before = store.getState();

    await expect(
      Promise.resolve().then(() => write(before)),
    ).rejects.toBeInstanceOf(RowRemovedError);
    expect(store.getState()).toBe(before);
    expect(sends).toBe(0);
  },
);

const unlinks: [
  string,
  (state: State) => unknown,
  (state: State) => unknown,
  unknown,
][] = [
  [
    "removeInitiativeProject",
    (s) => s.removeInitiativeProject("initiative", project),
    (s) => s.initiatives.initiative.project_ids,
    [],
  ],
  [
    "setInitiativeProjects",
    (s) => s.setInitiativeProjects("initiative", [project, "other"]),
    (s) => s.initiatives.initiative.project_ids,
    [project, "other"],
  ],
  [
    "setOpsGroupTask",
    (s) => s.setOpsGroupTask("group", null),
    (s) => s.opsGroups.group.signal_task_id,
    undefined,
  ],
  [
    "setOpsSourceProject",
    (s) => s.setOpsSourceProject("source", null),
    (s) => s.opsSources.source.project_id,
    undefined,
  ],
];

test.each(unlinks)(
  "%s can edit the link after its target is removed",
  async (name, write, read, expected) => {
    const store = __createInboxStoreForTests();
    const removedRows: RemovedRows = {};
    markRemoved(
      removedRows,
      removedRowsWindowId(),
      `projects:${project}`,
      { _id: project },
      "dir:team",
      1,
    );
    markRemoved(
      removedRows,
      removedRowsWindowId(),
      `tasks:${task}`,
      { _id: task },
      `project:${project}`,
      1,
    );
    const state = store.getState();
    state.syncTable("initiatives", [
      { _id: "initiative", project_ids: [project] },
    ]);
    state.syncTable("opsGroups", [{ _id: "group", signal_task_id: task }]);
    state.syncTable("opsSources", [{ _id: "source", project_id: project }]);
    store.setState({ removedRows });
    const dispatched: string[] = [];
    state._setDispatch(async (action) => {
      dispatched.push(action);
      return null;
    });

    await write(store.getState());
    expect(read(store.getState())).toEqual(expected);
    expect(dispatched).toEqual([name]);
  },
);

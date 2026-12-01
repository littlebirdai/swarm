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

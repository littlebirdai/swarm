import { expect, test } from "bun:test";
import { scopeRemovalRows, scopeProtectedKeys } from "./scope-removals";
import { splitProtectedRemovals } from "./scope-commit";

const id = "a".repeat(32);
const other = "b".repeat(32);
const project = "project:project";
const channel = "channel:channel";

test("revocation leaves task and detail available through a subscribed owner scope", () => {
  const state = {
    tasks: {
      [id]: {
        _id: id,
        user_id: "viewer",
        workspace: "team:team",
        project_id: "project",
      },
      [other]: {
        _id: other,
        user_id: "other",
        workspace: "team:team",
        project_id: "project",
      },
    },
    taskComments: { [id]: { _id: id }, [other]: { _id: other } },
  };
  expect(
    scopeRemovalRows(state, project, new Set(["user:viewer"]), "viewer"),
  ).toEqual([
    { collection: "tasks", id: other, row: null },
    {
      collection: "taskComments",
      id: other,
      row: null,
      parent: { collection: "tasks", id: other },
    },
  ]);
});

test("channel eviction defers a failed send and removes a clean server-flagged row", () => {
  const state = {
    chatMessages: {
      [id]: { _id: id, channel_id: "channel", _failReason: "offline" },
      [other]: { _id: other, channel_id: "channel", sync_local_only: true },
    },
    chatThreadSummaries: { [other]: { _id: other, channel_id: "channel" } },
  };
  const rows = scopeRemovalRows(state, channel, new Set(), "viewer");
  const protectedRows = scopeProtectedKeys(state, rows, {
    scopeOutboxReady: true,
    activeOutboxKeys: new Set(),
    openRows: new Set(),
  });
  const result = splitProtectedRemovals(
    { scope: channel, mode: "evicted", rows },
    protectedRows,
  );
  expect(result.rows.map((row) => row.collection + ":" + row.id)).toEqual([
    "chatMessages:" + other,
    "chatThreadSummaries:" + other,
  ]);
  expect(result.deferrals["chatMessages:" + id]?.reason).toBe("evicted");
});

test("an unseeded outbox defers clean evictions and a revocation still removes rows", () => {
  const state = {
    docs: {
      [id]: {
        _id: id,
        user_id: "other",
        workspace: "team:team",
        project_id: "project",
      },
    },
  };
  const rows = scopeRemovalRows(state, project, new Set(), "viewer");
  const protectedRows = scopeProtectedKeys(state, rows, {
    scopeOutboxReady: false,
    activeOutboxKeys: new Set(),
    openRows: new Set(),
  });
  expect(
    splitProtectedRemovals(
      { scope: project, mode: "evicted", rows },
      protectedRows,
    ).rows,
  ).toEqual([]);
  expect(
    splitProtectedRemovals(
      { scope: project, mode: "revoked", rows },
      protectedRows,
    ).rows,
  ).toEqual(rows);
});

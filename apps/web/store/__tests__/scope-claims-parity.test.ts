import { expect, test } from "bun:test";
import type {
  ChangeEntity,
  ChangeScope,
} from "@codecast/convex/convex/changeLog";
import { scopesForChange } from "@codecast/convex/convex/lib/sync-log.state";
import {
  scopesForEntity,
  type ScopeCollection,
  type ScopeRow,
} from "../scope-replay-rows";

const owner = "owner";
const viewer = "viewer";
const project = {
  owner_user_id: owner,
  workspace: "team:team",
  home_scope: "project:project",
};
const cases: {
  table: ChangeEntity;
  collection: ScopeCollection;
  scope: ChangeScope;
  row: ScopeRow;
  parent?: ScopeRow;
  expected: string[];
}[] = [
  {
    table: "tasks",
    collection: "tasks",
    scope: { ...project, grants: [viewer] },
    row: {
      _id: "task",
      user_id: owner,
      assignee: `user:${viewer}`,
      workspace: project.workspace,
      project_id: "project",
    },
    expected: ["user:owner", "user:viewer", "project:project"],
  },
  {
    table: "docs",
    collection: "docs",
    scope: project,
    row: {
      _id: "doc",
      user_id: owner,
      workspace: project.workspace,
      home_scope: project.home_scope,
    },
    expected: ["user:owner", "project:project"],
  },
  {
    table: "plans",
    collection: "plans",
    scope: {
      owner_user_id: owner,
      workspace: "user:owner",
      home_scope: "user:owner",
    },
    row: { _id: "plan", user_id: owner, workspace: "user:owner" },
    expected: ["user:owner"],
  },
  {
    table: "projects",
    collection: "projects",
    scope: { ...project, home_scope: "dir:team" },
    row: { _id: "project", user_id: owner, workspace: project.workspace },
    expected: ["user:owner", "dir:team"],
  },
  {
    table: "conversations",
    collection: "sessions",
    scope: { ...project, grants: [viewer] },
    row: {
      _id: "session",
      user_id: owner,
      owned_by_me: true,
      workspace: project.workspace,
    },
    expected: ["user:owner", "user:viewer"],
  },
  {
    table: "chat_messages",
    collection: "chatMessages",
    scope: { owner_user_id: owner, home_scope: "channel:chat" },
    row: { _id: "message", user_id: owner, channel_id: "chat" },
    expected: ["channel:chat"],
  },
  {
    table: "chat_reactions",
    collection: "chatReactions",
    scope: { owner_user_id: owner, home_scope: "channel:chat" },
    row: { _id: "reaction", user_id: owner, message_id: "message" },
    parent: { _id: "message", channel_id: "chat" },
    expected: ["channel:chat"],
  },
];

for (const { table, collection, scope, row, parent, expected } of cases)
  test(`${table} claims agree on the server and after client projection`, () => {
    expect(scopesForChange(table, scope)).toEqual(expected);
    expect(scopesForEntity(collection, row, viewer, parent)).toEqual(expected);
  });

import { expect, test } from "bun:test";
import {
  followerPersistencePatches,
  withReplicatedApply,
} from "../followerPersistence";

test("a follower saves a synthetic row named by its own field lock", () => {
  const id = "repo:branch";
  const row = { _id: id };
  const patch = { op: "add" as const, path: ["shipTargets", id], value: row };
  expect(
    followerPersistencePatches([patch], {
      shipTargets: { [id]: row },
      pending: { [`shipTargets:${id}:status`]: { type: "field" } },
    }),
  ).toEqual([patch]);
});

test("followers skip authoritative shared rows and local UI state", () => {
  const patches = [
    "repoBrowse",
    "repoBrowseAccess",
    "sessions",
    "currentUser",
    "clientState",
    "tabs",
  ].map((key) => ({
    op: "add" as const,
    path: [key, "a".repeat(32)],
    value: {},
  }));
  expect(
    followerPersistencePatches(patches).map((patch) => patch.path[0]),
  ).toEqual(["repoBrowse", "repoBrowseAccess"]);
});

test("a follower writes its own protected stub and its deletion without echoing replicated rows", () => {
  const id = "local-draft";
  const authoritative = "a".repeat(32);
  const added = {
    op: "add" as const,
    path: ["chatMessages", id],
    value: { _id: id },
  };
  const received = {
    op: "add" as const,
    path: ["chatMessages", authoritative],
    value: { _id: authoritative },
  };
  const state = {
    chatMessages: { [id]: added.value, [authoritative]: received.value },
  };
  const remembered = new Set<string>();
  expect(
    followerPersistencePatches([added, received], state, remembered),
  ).toEqual([added]);
  const replayed = withReplicatedApply(() =>
    followerPersistencePatches([added], state, remembered),
  );
  expect(replayed).toEqual([]);
  const retired = { op: "remove" as const, path: ["chatMessages", id] };
  expect(
    followerPersistencePatches([retired], { chatMessages: {} }, remembered),
  ).toEqual([retired]);
});

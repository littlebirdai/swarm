import { expect, test } from "bun:test";
import { api } from "@codecast/convex/convex/_generated/api";
import { getFunctionName } from "convex/server";
import { act } from "react";
import { useInboxStore } from "../../store/inboxStore";
import { mountWeb } from "../../test-helpers/mountWeb";
import { useRemovedScopeProbes } from "../use-removed-scope-probes";

function Probe() {
  useRemovedScopeProbes();
  return null;
}

test("an open cache miss probes by ID and survives an unauthenticated reply", async () => {
  const id = "a".repeat(32);
  let authenticated = false;
  const query = api.taskWebList.webGetByIds;
  const { backend, clock, store } = await mountWeb(<Probe />, {
    authenticated: true,
    clock: true,
    setup(server, state) {
      server.set(query, () =>
        authenticated
          ? { status: "ok" as const, items: [] }
          : { status: "unauthenticated" as const },
      );
      state.syncTable("currentUser", { _id: "viewer" });
      useInboxStore.setState({ clientStateInitialized: true });
      state.setScopeViewTargets("task-page", [{ kind: "task", id }]);
    },
  });

  await clock!.advance(1);
  expect(backend.queryRequests).toContainEqual(
    expect.objectContaining({
      name: getFunctionName(query),
      args: { ids: [id] },
    }),
  );
  expect(Object.values(store.getState().removedRows)).toEqual([
    expect.objectContaining({ mark: "probing", bootProbe: true }),
  ]);

  authenticated = true;
  await act(async () => window.dispatchEvent(new Event("online")));
  await clock!.advance(1);
  expect(Object.values(store.getState().removedRows)).toEqual([
    expect.objectContaining({ mark: "deleted" }),
  ]);
});

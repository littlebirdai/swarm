import { expect, mock, test } from "bun:test";
import { action, mutativeMiddleware, type OutboxEntry } from "@platform/engine";
import { waitUntil } from "../persistence/sqlite/__tests__/worker-testkit";

test.each(["live", "drain"] as const)(
  "a %s dispatch removes its row under the originating account",
  async (mode) => {
    const accountId = "owner";
    const outbox = new Map<string, OutboxEntry>();
    const removed = mock(async (id: string, _accountId?: string) => {
      outbox.delete(id);
    });
    let state: unknown;
    const store = mutativeMiddleware(
      () => ({
        count: 0,
        bump: action(function (this: { count: number }) {
          this.count++;
        }),
      }),
      {
        dbName: "test",
        dbVersion: 1,
        registry: {},
        syncRegistry: {},
        outboxAccountId: () => accountId,
      },
      { retryDelays: [] },
    )(
      (next: unknown) => {
        state = next;
      },
      () => state,
      {},
    );
    state = store;
    store._setOutbox(
      async (row: OutboxEntry) => {
        outbox.set(row.id, row);
      },
      removed,
      async () => [...outbox.values()],
    );
    if (mode === "drain")
      outbox.set("parked", {
        id: "parked",
        accountId,
        action: "bump",
        args: [],
        ts: Date.now(),
      });
    store._setDispatch(async () => "ok");
    if (mode === "live") store.bump();
    await waitUntil(() => removed.mock.calls.length > 0);
    expect(removed.mock.calls.map(([, owner]) => owner)).toEqual([accountId]);
  },
);

import { describe, expect, test } from "bun:test";
import {
  createPrincipalDispatchOutbox,
  type MobileDispatchDatabase,
  type MobileDispatchOutboxEntry,
} from "./dispatch-outbox";
import {
  action,
  asyncAction,
  DispatchNotWiredError,
  mutativeMiddleware,
  PreBindAccountUnknownError,
  sync,
  type PlatformConfig,
} from "@platform/engine";

function memoryDatabase(): MobileDispatchDatabase {
  const rows = new Map<
    string,
    { principal_id: string; id: string; entry_json: string; ts: number }
  >();
  const mutate = (sql: string, params: unknown[]) => {
    if (sql.includes("INSERT INTO mobile_dispatch_outbox")) {
      const [principalId, id, entryJson, ts] = params as [
        string,
        string,
        string,
        number,
      ];
      rows.set(`${principalId}:${id}`, {
        principal_id: principalId,
        id,
        entry_json: entryJson,
        ts,
      });
      return;
    }
    if (sql.includes("DELETE FROM mobile_dispatch_outbox")) {
      const [principalId, id] = params as [string, string];
      rows.delete(`${principalId}:${id}`);
    }
  };
  return {
    async execAsync() {},
    runSync(sql, ...params) {
      mutate(sql, params);
    },
    async runAsync(sql, ...params) {
      mutate(sql, params);
    },
    async getAllAsync(_sql, ...params) {
      const [principalId] = params as [string];
      return [...rows.values()]
        .filter((row) => row.principal_id === principalId)
        .sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id));
    },
  };
}

const entry = (id: string, ts: number): MobileDispatchOutboxEntry => ({
  id,
  action: "createSession",
  args: [{ session_id: id, agent_type: "codex" }],
  patches: undefined,
  result: undefined,
  ts,
  accountId: "user-a",
});

function middlewareHarness(
  outbox: ReturnType<typeof createPrincipalDispatchOutbox> | null,
  account: { id: string | null } = { id: "user-a" },
) {
  const config: PlatformConfig = {
    dbName: "mobile-outbox-test",
    dbVersion: 1,
    registry: {
      records: { persistence: { kind: "collection", key: "records" } },
      tasks: {
        persistence: { kind: "collection", key: "tasks" },
        localFirst: true,
        dispatchTable: { table: "tasks", kind: "collection" },
      },
      pending: { persistence: { kind: "meta", key: "pending" } },
    },
    syncRegistry: {},
    outboxAccountId: () => account.id,
  };
  let state: any;
  const wrapped = mutativeMiddleware(
    () => ({
      records: {} as Record<string, unknown>,
      tasks: {} as Record<string, any>,
      pending: {} as Record<string, any>,
      createThing: asyncAction(function (this: any, id: string) {
        this.records[id] = { id };
      }),
      seedTask: sync(function (this: any, id: string, title: string) {
        this.tasks[id] = { _id: id, title };
      }),
      renameTask: action(function (this: any, id: string, title: string) {
        this.tasks[id].title = title;
      }),
    }),
    config,
    { retryDelays: [], lockManager: null },
  )(
    (next: any) => {
      state = next;
    },
    () => state,
    {},
  );
  state = wrapped;
  if (outbox) wrapped._setOutbox(outbox.enqueue, outbox.remove, outbox.load);
  return { store: wrapped, state: () => state };
}

async function waitUntil(cond: () => Promise<boolean>) {
  for (let i = 0; i < 500 && !(await cond()); i++) await Bun.sleep(2);
}

describe("a phone boot before SQLite opens and dispatch binds", () => {
  test("keeps a write in memory, never copies it into SQLite, and sends it once dispatch binds", async () => {
    const { store } = middlewareHarness(null);
    expect(
      await store.createThing("before-open").catch((e: unknown) => e),
    ).toEqual(new DispatchNotWiredError("createThing", true));
    const outbox = createPrincipalDispatchOutbox(memoryDatabase(), "user-a");
    store._setOutbox(outbox.enqueue, outbox.remove, outbox.load);
    expect(await outbox.load()).toEqual([]);

    const sent: unknown[] = [];
    store._setDispatch(async (_action: string, args: unknown) => {
      sent.push(args);
    });
    await waitUntil(async () => sent.length > 0);
    store._drainOutbox();
    await Bun.sleep(10);
    expect(sent).toEqual([["before-open"]]);
    expect(await outbox.load()).toEqual([]);
  });

  test("refuses a write made while no account is known", async () => {
    const { store } = middlewareHarness(null, { id: null });
    expect(
      await store.createThing("no-account").catch((e: unknown) => e),
    ).toBeInstanceOf(PreBindAccountUnknownError);
  });

  test("sends a write made after dispatch binds but before SQLite opens", async () => {
    const { store } = middlewareHarness(null);
    const sent: unknown[] = [];
    store._setDispatch(async (_action: string, args: unknown) => {
      sent.push(args);
    });
    await store.createThing("dispatch-only");
    expect(sent).toEqual([["dispatch-only"]]);
  });

  test("an account switch before SQLite opens never sends the old account's write", async () => {
    const account = { id: "user-a" as string | null };
    const { store } = middlewareHarness(null, account);
    await store.createThing("old-account").catch(() => {});
    store._clearRuntimeBindings();
    account.id = "user-b";
    const outbox = createPrincipalDispatchOutbox(memoryDatabase(), "user-b");
    store._setOutbox(outbox.enqueue, outbox.remove, outbox.load);
    const sent: unknown[] = [];
    store._setDispatch(async (_action: string, args: unknown) => {
      sent.push(args);
    });
    await Bun.sleep(20);
    expect(await outbox.load()).toEqual([]);
    expect(sent).toEqual([]);
  });
});

describe("a write parked in SQLite before dispatch binds", () => {
  test("releases its lock when the server refuses it", async () => {
    const outbox = createPrincipalDispatchOutbox(memoryDatabase(), "user-a");
    const { store, state } = middlewareHarness(outbox);
    const id = "t".repeat(32);
    store.seedTask(id, "server");
    store.renameTask(id, "refused");
    expect(state().pending[`tasks:${id}:title`]).toBeDefined();
    const [stored] = await outbox.load();
    expect(stored?.locks?.map((lock) => lock.key)).toEqual([
      `tasks:${id}:title`,
    ]);

    store._setDispatch(async () => {
      throw new Error("Uncaught Error: refused");
    });
    await waitUntil(async () => (await outbox.load()).length === 0);
    expect(await outbox.load()).toEqual([]);
    expect(state().pending[`tasks:${id}:title`]).toBeUndefined();
    expect(state().tasks[id].title).toBe("server");
  });
});

test("keeps the replay order and owner fields of a row", async () => {
  const outbox = createPrincipalDispatchOutbox(memoryDatabase(), "user-a");
  const row = {
    ...entry("ordered", 5),
    owner: "window-1",
    operationSchemaVersion: 1,
    coalesceKey: "key",
    after: ["earlier"],
  };
  outbox.enqueue(row);
  expect(await outbox.load()).toEqual([row]);
});

describe("principal-scoped mobile dispatch outbox", () => {
  test("never loads or removes another principal's rows", async () => {
    const database = memoryDatabase();
    const alice = createPrincipalDispatchOutbox(database, "user-alice");
    const bob = createPrincipalDispatchOutbox(database, "user-bob");

    await alice.enqueue({ ...entry("a", 2), accountId: "user-alice" });
    await bob.enqueue({ ...entry("b", 1), accountId: "user-bob" });

    expect((await alice.load()).map((row) => row.id)).toEqual(["a"]);
    expect((await bob.load()).map((row) => row.id)).toEqual(["b"]);

    await alice.remove("b");
    expect((await bob.load()).map((row) => row.id)).toEqual(["b"]);
  });

  test("round-trips replay metadata in stable creation order", async () => {
    const outbox = createPrincipalDispatchOutbox(memoryDatabase(), "user-a");
    await outbox.enqueue({
      ...entry("later", 20),
      attempts: 4,
      queuedAt: 19,
    });
    await outbox.enqueue(entry("earlier", 10));

    expect(await outbox.load()).toEqual([
      entry("earlier", 10),
      { ...entry("later", 20), attempts: 4, queuedAt: 19 },
    ]);
  });

  test("never stores or loads a row without the principal's account", async () => {
    const database = memoryDatabase();
    const outbox = createPrincipalDispatchOutbox(database, "user-a");
    const unstamped: MobileDispatchOutboxEntry = {
      id: "unstamped",
      action: "createSession",
      args: [],
      patches: undefined,
      result: undefined,
      ts: 1,
    };
    outbox.enqueue(unstamped);
    expect(await database.getAllAsync("", "user-a")).toEqual([]);
    database.runSync(
      "INSERT INTO mobile_dispatch_outbox",
      "user-a",
      unstamped.id,
      JSON.stringify(unstamped),
      unstamped.ts,
    );
    expect(await outbox.load()).toEqual([]);
    expect(await database.getAllAsync("", "user-a")).toEqual([]);
  });

  test("rejects an empty principal binding", () => {
    expect(() => createPrincipalDispatchOutbox(memoryDatabase(), "")).toThrow(
      "principal",
    );
  });

  test("surfaces an enqueue storage failure synchronously", () => {
    const database = memoryDatabase();
    database.runSync = () => {
      throw new Error("disk unavailable");
    };
    const outbox = createPrincipalDispatchOutbox(database, "user-a");

    let thrown: unknown;
    try {
      outbox.enqueue(entry("not-durable", 1));
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe("disk unavailable");
  });

  test("middleware reports parked only after the native row exists", async () => {
    const outbox = createPrincipalDispatchOutbox(memoryDatabase(), "user-a");
    const { store } = middlewareHarness(outbox);

    await expect(store.createThing("intent-a")).rejects.toEqual(
      new DispatchNotWiredError("createThing", true),
    );
    expect((await outbox.load()).map((row) => row.action)).toEqual([
      "createThing",
    ]);
  });

  test("middleware propagates a failed native insert instead of parked:true", () => {
    const database = memoryDatabase();
    database.runSync = () => {
      throw new Error("disk unavailable");
    };
    const { store } = middlewareHarness(
      createPrincipalDispatchOutbox(database, "user-a"),
    );

    expect(() => store.createThing("intent-a")).toThrow("disk unavailable");
  });
});

test("a mobile drain forwards the SQLite owner and skips conflicting rows", async () => {
  const database = memoryDatabase();
  const outbox = createPrincipalDispatchOutbox(database, "user-a");
  const valid = entry(crypto.randomUUID(), Date.now());
  outbox.enqueue(valid);
  const foreign = {
    ...entry(crypto.randomUUID(), valid.ts + 1),
    accountId: "user-b",
  };
  database.runSync(
    "INSERT INTO mobile_dispatch_outbox",
    "user-a",
    foreign.id,
    JSON.stringify(foreign),
    foreign.ts,
  );
  expect((await outbox.load()).map((row) => row.id)).toEqual([valid.id]);
  const delivered = Promise.withResolvers<unknown>();
  const { store } = middlewareHarness(outbox);
  store._setDispatch(
    async (
      _action: string,
      _args: unknown,
      _patches: unknown,
      _result: unknown,
      _commandId: unknown,
      meta: unknown,
    ) => {
      delivered.resolve(meta);
    },
  );
  expect(await delivered.promise).toMatchObject({
    outbox: { id: valid.id, accountId: "user-a", queuedAt: valid.ts },
  });
  expect((await outbox.load()).map((row) => row.id)).not.toContain(foreign.id);
});

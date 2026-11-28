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
  sync,
} from "@codecast/web/store/mutativeMiddleware";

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
});

function middlewareHarness(
  outbox: ReturnType<typeof createPrincipalDispatchOutbox> | null,
) {
  let state: any;
  const wrapped = mutativeMiddleware(
    () => ({
      records: {} as Record<string, unknown>,
      createThing: asyncAction(function (this: any, id: string) {
        this.records[id] = { id };
      }),
    }),
    { retryDelays: [] },
  )(
    (next: any) => {
      state = next;
    },
    () => state,
    {},
  );
  state = wrapped;
  if (outbox) wrapped._setOutbox(outbox.enqueue, outbox.remove, outbox.load);
  return wrapped;
}

describe("a phone boot before SQLite opens and dispatch binds", () => {
  test("keeps a write, moves it into the principal's outbox, and sends it once dispatch binds", async () => {
    const store = middlewareHarness(null);
    expect(
      await store.createThing("before-open").catch((e: unknown) => e),
    ).toEqual(new DispatchNotWiredError("createThing", true));
    const outbox = createPrincipalDispatchOutbox(memoryDatabase(), "user-a");
    store._setOutbox(outbox.enqueue, outbox.remove, outbox.load);
    store._drainOutbox();
    expect((await outbox.load()).map((row) => row.args)).toEqual([
      ["before-open"],
    ]);

    const sent: unknown[] = [];
    store._setDispatch(async (_action: string, args: unknown) => {
      sent.push(args);
    });
    for (let i = 0; i < 200 && (await outbox.load()).length > 0; i++)
      await Bun.sleep(2);
    await Bun.sleep(10);
    expect(sent).toEqual([["before-open"]]);
    expect(await outbox.load()).toEqual([]);
  });

  test("sends a write made after dispatch binds but before SQLite opens", async () => {
    const store = middlewareHarness(null);
    const sent: unknown[] = [];
    store._setDispatch(async (_action: string, args: unknown) => {
      sent.push(args);
    });
    await store.createThing("dispatch-only");
    expect(sent).toEqual([["dispatch-only"]]);
  });

  test("an account switch before SQLite opens never writes the old account's write into the new outbox", async () => {
    const store = middlewareHarness(null);
    await store.createThing("old-account").catch(() => {});
    store._clearRuntimeBindings();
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

describe("a write moved from the pre-bind queue into SQLite", () => {
  test("releases its lock when the server refuses it", async () => {
    let state: any;
    const store = mutativeMiddleware(
      () => ({
        tasks: {} as Record<string, any>,
        pending: {} as Record<string, any>,
        seedTask: sync(function (this: any, id: string, title: string) {
          this.tasks[id] = { _id: id, title };
        }),
        renameTask: action(function (this: any, id: string, title: string) {
          this.tasks[id].title = title;
        }),
      }),
      { retryDelays: [] },
    )(
      (next: any) => {
        state = next;
      },
      () => state,
      {},
    );
    state = store;
    const id = "t".repeat(32);
    store.seedTask(id, "server");
    store.renameTask(id, "refused");
    expect(state.pending[`tasks:${id}:title`]).toBeDefined();

    const outbox = createPrincipalDispatchOutbox(memoryDatabase(), "user-a");
    store._setOutbox(outbox.enqueue, outbox.remove, outbox.load);
    const [stored] = await outbox.load();
    expect(stored?.locks?.map((lock) => lock.key)).toEqual([
      `tasks:${id}:title`,
    ]);

    store._setDispatch(async () => {
      throw new Error("Uncaught Error: refused");
    });
    for (let i = 0; i < 200 && (await outbox.load()).length > 0; i++)
      await Bun.sleep(2);
    expect(await outbox.load()).toEqual([]);
    expect(state.pending[`tasks:${id}:title`]).toBeUndefined();
    expect(state.tasks[id].title).toBe("server");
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
  expect(await outbox.load()).toEqual([{ ...row, accountId: "user-a" }]);
});

describe("principal-scoped mobile dispatch outbox", () => {
  test("never loads or removes another principal's rows", async () => {
    const database = memoryDatabase();
    const alice = createPrincipalDispatchOutbox(database, "user-alice");
    const bob = createPrincipalDispatchOutbox(database, "user-bob");

    await alice.enqueue(entry("a", 2));
    await bob.enqueue(entry("b", 1));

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
      accountId: "user-a",
      queuedAt: 19,
    });
    await outbox.enqueue(entry("earlier", 10));

    expect(await outbox.load()).toEqual([
      { ...entry("earlier", 10), accountId: "user-a" },
      { ...entry("later", 20), attempts: 4, accountId: "user-a", queuedAt: 19 },
    ]);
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
    const store = middlewareHarness(outbox);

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
    const store = middlewareHarness(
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
  const state = middlewareHarness(outbox);
  state._setDispatch(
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

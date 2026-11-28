import { describe, expect, it } from "bun:test";
import {
  action,
  asyncAction,
  DispatchNotWiredError,
  isPermanentDispatchError,
  mutativeMiddleware,
  OutboxTooStaleError,
  PreBindQueueFullError,
  PreBindWriteDiscardedError,
  receiptAsyncAction,
  sync,
} from "./middleware";
import type { OutboxEntry, PlatformConfig } from "./types";

const A = "a".repeat(32);
const B = "b".repeat(32);
const C = "c".repeat(32);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const outcome = (promise: Promise<unknown>, ms = 500) =>
  Promise.race([
    promise.then((value) => ({ value }), (error: unknown) => ({ error })),
    sleep(ms).then(() => "pending" as const),
  ]);
async function waitFor(cond: () => boolean, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await sleep(2);
  }
}

function makeStore(opts?: { cap?: number; account?: { id: string | null } }) {
  const account = opts?.account;
  const config: PlatformConfig = {
    dbName: "test",
    dbVersion: 1,
    registry: {
      items: {
        persistence: { kind: "collection", key: "items" },
        localFirst: true,
        dispatchTable: { table: "item_rows", kind: "collection" },
      },
      pending: { persistence: { kind: "meta", key: "pending" } },
      notes: { persistence: { kind: "collection", key: "notes" } },
    },
    syncRegistry: {},
    ...(account ? { outboxAccountId: () => account.id } : {}),
  };
  let state: any;
  const set = (next: any) => { state = next; };
  const get = () => state;
  const wrapped = mutativeMiddleware(
    () => ({
      items: {} as Record<string, any>,
      notes: {} as Record<string, any>,
      pending: {} as Record<string, any>,
      note: action(function (this: any, id: string) {
        this.notes[id] = { _id: id };
      }),
      poke: action(function (this: any, id: string, title = "t") {
        this.items[id] = { _id: id, title };
      }),
      seed: sync(function (this: any, id: string, title: string) {
        this.items[id] = { _id: id, title };
      }),
      rename: action(function (this: any, id: string, title: string) {
        this.items[id].title = title;
      }),
      pokeAsync: asyncAction(function (this: any, id: string) {
        this.items[id] = { _id: id };
      }),
      createThing: receiptAsyncAction(function (this: any, id: string) {
        this.items[id] = { _id: id };
        return { stubId: id };
      }),
    }),
    config,
    {
      retryDelays: [],
      storageWatchdogMs: 50_000,
      lockManager: null,
      ...(opts?.cap !== undefined ? { preBindWriteCap: opts.cap } : {}),
    },
  )(set, get, { setState: (partial: any) => { state = { ...state, ...partial }; } });
  state = wrapped;

  const sent: Array<{ action: string; args: any[]; result: any }> = [];
  const errors: Array<{ action: string; error: unknown }> = [];
  const outbox = new Map<string, OutboxEntry>();
  return {
    wrapped,
    sent,
    errors,
    outbox,
    get state() { return state; },
    bindHeldDispatch() {
      const gates: Array<() => void> = [];
      wrapped._setDispatch(async (a: string, args: any[], _patches: any, result: any) => {
        sent.push({ action: a, args, result });
        await new Promise<void>((resolve) => gates.push(resolve));
        return {};
      });
      return gates;
    },
    bindDispatch(reply: (action: string, result: any) => unknown = () => ({})) {
      wrapped._setDispatch(async (a: string, args: any[], _patches: any, result: any) => {
        sent.push({ action: a, args, result });
        return reply(a, result);
      });
    },
    bindErrors() {
      wrapped._setDispatchError((a: string, error: unknown) => { errors.push({ action: a, error }); });
    },
    bindOutbox() {
      wrapped._setOutbox(
        async (entry: OutboxEntry) => { outbox.set(entry.id, entry); },
        async (id: string) => { outbox.delete(id); },
        async () => [...outbox.values()].sort((a, b) => a.ts - b.ts),
      );
    },
  };
}

const sentOf = (s: ReturnType<typeof makeStore>) => s.sent.map((d) => [d.action, d.args[0], d.args[1]]);

describe("writes made before dispatch or outbox binds", () => {
  it("are sent once, in call order, when dispatch binds", async () => {
    const s = makeStore();
    s.wrapped.poke(A, "first");
    s.wrapped.rename(A, "second");
    s.wrapped.poke(B, "third");
    expect(s.state.items[A].title).toBe("second");
    expect(s.state.pending[`items:${A}:title`]).toBeDefined();

    s.bindDispatch();
    await waitFor(() => s.sent.length === 3);
    await sleep(20);
    expect(sentOf(s)).toEqual([
      ["poke", A, "first"],
      ["rename", A, "second"],
      ["poke", B, "third"],
    ]);
    s.wrapped._drainOutbox();
    await sleep(20);
    expect(s.sent).toHaveLength(3);
  });

  it("move into the outbox when it binds and are sent from there in order", async () => {
    const s = makeStore();
    s.wrapped.poke(A, "first");
    s.wrapped.poke(B, "second");
    s.bindOutbox();
    await waitFor(() => s.outbox.size === 2);
    expect([...s.outbox.values()].map((e) => e.args[0])).toEqual([A, B]);

    s.bindDispatch();
    await waitFor(() => s.sent.length === 2 && s.outbox.size === 0);
    await sleep(20);
    expect(sentOf(s)).toEqual([
      ["poke", A, "first"],
      ["poke", B, "second"],
    ]);
  });

  it("go behind the writes queued before them when a later write is sent live", async () => {
    const s = makeStore();
    s.wrapped.seed(A, "server");
    s.wrapped.rename(A, "queued");
    s.bindDispatch();
    s.wrapped.rename(A, "live");
    await waitFor(() => s.sent.length === 2);
    await sleep(20);
    expect(sentOf(s)).toEqual([
      ["rename", A, "queued"],
      ["rename", A, "live"],
    ]);
    expect(s.state.items[A].title).toBe("live");
  });

  it("tell an async caller its write is parked, not lost", async () => {
    const s = makeStore();
    const error = await s.wrapped.pokeAsync(A).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DispatchNotWiredError);
    expect((error as DispatchNotWiredError).parked).toBe(true);
    s.bindDispatch();
    await waitFor(() => s.sent.length === 1);
    expect(s.sent[0]!.action).toBe("pokeAsync");
  });

  it("resolve a receipt command once dispatch binds and acknowledges it", async () => {
    const s = makeStore();
    const pending = s.wrapped.createThing(A);
    s.bindDispatch((_a, result) => ({
      commandId: result.commandId,
      status: "acknowledged",
      result: { _id: B },
    }));
    expect(await outcome(pending)).toEqual({ value: { _id: B } });
    expect(s.sent).toHaveLength(1);
  });
});

describe("the pre-bind queue cap", () => {
  it("refuses a write past the cap through the dispatch error function and lifts its lock", async () => {
    const s = makeStore({ cap: 2 });
    s.bindErrors();
    s.wrapped.poke(A);
    s.wrapped.poke(B);
    s.wrapped.poke(C);
    expect(s.errors).toHaveLength(1);
    expect(s.errors[0]!.action).toBe("poke");
    expect(s.errors[0]!.error).toBeInstanceOf(PreBindQueueFullError);
    expect((s.errors[0]!.error as DispatchNotWiredError).parked).toBe(false);
    expect(s.state.pending[`items:${C}`]).toBeUndefined();
    expect(s.state.pending[`items:${A}`]).toBeDefined();

    s.bindDispatch();
    await waitFor(() => s.sent.length === 2);
    await sleep(20);
    expect(sentOf(s).map(([, id]) => id)).toEqual([A, B]);
  });

  it("rejects an async caller past the cap as not parked", async () => {
    const s = makeStore({ cap: 1 });
    s.bindErrors();
    s.wrapped.poke(A);
    const plain = await s.wrapped.pokeAsync(B).catch((e: unknown) => e);
    const receipt = await s.wrapped.createThing(C).catch((e: unknown) => e);
    expect(plain).toBeInstanceOf(PreBindQueueFullError);
    expect(receipt).toBeInstanceOf(PreBindQueueFullError);
    expect(s.errors.map((e) => e.action)).toEqual(["pokeAsync", "createThing"]);
  });

  it("reports a refusal made before the error function binds when it binds", () => {
    const s = makeStore({ cap: 1 });
    s.wrapped.poke(A);
    s.wrapped.poke(B);
    expect(s.errors).toEqual([]);
    s.bindErrors();
    expect(s.errors).toHaveLength(1);
    expect(s.errors[0]!.error).toBeInstanceOf(PreBindQueueFullError);
  });
});

describe("an account boundary", () => {
  it("discards the queued writes and never sends them as the next account", async () => {
    const s = makeStore();
    s.bindErrors();
    s.wrapped.poke(A, "old account");
    const receipt = s.wrapped.createThing(B);
    s.wrapped._clearRuntimeBindings();
    expect(await outcome(receipt)).toEqual({ error: expect.any(PreBindWriteDiscardedError) });
    expect(s.state.pending[`items:${A}`]).toBeUndefined();
    expect(s.errors).toEqual([]);

    s.wrapped.poke(C, "new account");
    s.bindDispatch();
    await waitFor(() => s.sent.length === 1);
    await sleep(20);
    expect(sentOf(s)).toEqual([["poke", C, "new account"]]);
  });

  it("refuses a queued write stamped for another account instead of sending it", async () => {
    const account = { id: "user-1" as string | null };
    const s = makeStore({ account });
    s.bindErrors();
    s.wrapped.poke(A, "user one");
    account.id = "user-2";
    s.wrapped.poke(B, "user two");
    s.bindDispatch();
    await waitFor(() => s.sent.length === 1);
    await sleep(20);
    expect(sentOf(s)).toEqual([["poke", B, "user two"]]);
    expect(s.state.pending[`items:${A}`]).toBeUndefined();
    expect(s.errors).toEqual([]);
  });

  it("does not copy a write stamped for another account into the new outbox", async () => {
    const account = { id: "user-1" as string | null };
    const s = makeStore({ account });
    s.bindErrors();
    s.wrapped.poke(A, "user one");
    account.id = "user-2";
    s.bindOutbox();
    await sleep(20);
    expect(s.outbox.size).toBe(0);
    expect(s.state.pending[`items:${A}`]).toBeUndefined();
  });

  it("forgets a cap refusal that waited for the error function", () => {
    const s = makeStore({ cap: 1 });
    s.wrapped.poke(A);
    s.wrapped.poke(B);
    s.wrapped._clearRuntimeBindings();
    s.bindErrors();
    expect(s.errors).toEqual([]);
  });
});

describe("drain and retirement", () => {
  it("never re-sends a row whose removal finishes after the drain read the outbox", async () => {
    const s = makeStore();
    let holdRemove = false;
    let holdLoad = false;
    const removeGate: Array<() => void> = [];
    const loadGate: Array<() => void> = [];
    let loads = 0;
    s.wrapped._setOutbox(
      async (entry: OutboxEntry) => { s.outbox.set(entry.id, entry); },
      async (id: string) => {
        if (holdRemove) await new Promise<void>((resolve) => removeGate.push(resolve));
        s.outbox.delete(id);
      },
      async () => {
        const rows = [...s.outbox.values()].sort((a, b) => a.ts - b.ts);
        loads++;
        if (holdLoad) await new Promise<void>((resolve) => loadGate.push(resolve));
        return rows;
      },
    );
    s.bindDispatch();
    await sleep(10);
    holdRemove = true;
    s.wrapped.poke(A);
    await waitFor(() => removeGate.length === 1);

    holdLoad = true;
    const before = loads;
    s.wrapped._drainOutbox();
    await waitFor(() => loads > before);
    removeGate.shift()!();
    await sleep(5);
    loadGate.shift()!();
    await sleep(20);
    expect(s.sent.map((d) => d.action)).toEqual(["poke"]);
  });
});

describe("refusals of queued writes", () => {
  it("count as permanent, so the app reports them and rolls them back", () => {
    expect(isPermanentDispatchError(new PreBindQueueFullError("poke", 1))).toBe(true);
    expect(isPermanentDispatchError(new OutboxTooStaleError("poke", 8 * 86_400_000))).toBe(true);
  });
});

describe("order while dispatch is bound and the outbox is not", () => {
  it("sends a write that shares no cell with the queue after the queued writes", async () => {
    const s = makeStore();
    s.wrapped.poke(A, "queued");
    const gates = s.bindHeldDispatch();
    await waitFor(() => s.sent.length === 1);
    s.wrapped.note(B);
    await sleep(20);
    expect(s.sent.map((d) => d.action)).toEqual(["poke"]);
    gates.shift()!();
    await waitFor(() => s.sent.length === 2);
    gates.shift()!();
    await sleep(20);
    expect(s.sent.map((d) => d.action)).toEqual(["poke", "note"]);
  });

  it("applies the cap to a write that joins the queue after dispatch binds", async () => {
    const s = makeStore({ cap: 1 });
    s.bindErrors();
    s.wrapped.poke(A);
    const gates = s.bindHeldDispatch();
    await waitFor(() => s.sent.length === 1);
    s.wrapped.note(B);
    expect(s.errors.map((e) => e.error)).toEqual([expect.any(PreBindQueueFullError)]);
    gates.shift()!();
    await sleep(20);
    expect(s.sent.map((d) => d.action)).toEqual(["poke"]);
  });
});

describe("the outbox binding while a queued write is on the wire", () => {
  it("removes the copied row after the send, so no later drain sends it again", async () => {
    const s = makeStore();
    s.wrapped.poke(A);
    const gates = s.bindHeldDispatch();
    await waitFor(() => s.sent.length === 1);
    s.bindOutbox();
    expect(s.outbox.size).toBe(1);
    gates.shift()!();
    await waitFor(() => s.outbox.size === 0);
    s.wrapped._drainOutbox();
    await sleep(20);
    gates.forEach((release) => release());
    expect(s.sent).toHaveLength(1);
  });

  it("removes a row whose copy commits after the send settled", async () => {
    const s = makeStore();
    s.wrapped.poke(A);
    const commits: Array<() => void> = [];
    s.wrapped._setOutbox(
      async (entry: OutboxEntry) => {
        await new Promise<void>((resolve) => commits.push(resolve));
        s.outbox.set(entry.id, entry);
      },
      async (id: string) => { s.outbox.delete(id); },
      async () => [...s.outbox.values()].sort((a, b) => a.ts - b.ts),
    );
    s.bindDispatch();
    await waitFor(() => s.sent.length === 1);
    await sleep(10);
    commits.shift()!();
    await sleep(20);
    expect(s.outbox.size).toBe(0);
    s.wrapped._drainOutbox();
    await sleep(20);
    expect(s.sent).toHaveLength(1);
  });
});

describe("a queued write made before the account was known", () => {
  it("is discarded when another account binds, never copied or sent", async () => {
    const account = { id: null as string | null };
    const s = makeStore({ account });
    s.wrapped.poke(A, "no account");
    account.id = "user-2";
    s.bindOutbox();
    s.bindDispatch();
    await sleep(30);
    expect(s.outbox.size).toBe(0);
    expect(s.sent).toEqual([]);
    expect(s.state.pending[`items:${A}`]).toBeUndefined();
  });
});

describe("discarding the queue", () => {
  it("writes nothing through the outgoing account's storage", async () => {
    const s = makeStore();
    const writes: unknown[] = [];
    s.wrapped._setIDBWrite((patches: unknown) => { writes.push(patches); });
    s.wrapped.poke(A);
    await sleep(5);
    writes.length = 0;
    s.wrapped._clearRuntimeBindings();
    await sleep(5);
    expect(s.state.pending[`items:${A}`]).toBeUndefined();
    expect(writes).toEqual([]);
  });

  it("rejects a plain async caller as discarded, not parked", async () => {
    const s = makeStore();
    const pending = s.wrapped.pokeAsync(A);
    s.wrapped._clearRuntimeBindings();
    expect(await outcome(pending)).toEqual({ error: expect.any(PreBindWriteDiscardedError) });
  });

  it("on sign-out drops the queued writes and rejects their callers", async () => {
    const s = makeStore();
    s.wrapped.poke(A);
    const receipt = s.wrapped.createThing(B);
    s.wrapped._discardPreBindWrites();
    expect(await outcome(receipt)).toEqual({ error: expect.any(PreBindWriteDiscardedError) });
    expect(s.state.pending[`items:${A}`]).toBeUndefined();
    s.bindDispatch();
    await sleep(20);
    expect(s.sent).toEqual([]);
  });
});

import { describe, expect, it } from "bun:test";
import {
  action,
  asyncAction,
  DispatchNotWiredError,
  isPermanentDispatchError,
  mutativeMiddleware,
  OutboxTooStaleError,
  PreBindAccountUnknownError,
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

function makeStore(opts?: { cap?: number; account?: { id: string | null }; drainStorageTimeoutMs?: number }) {
  const account = opts?.account;
  const dropped: string[] = [];
  const continued: string[] = [];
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
    onDroppedOutboxEntry: (entry) => { dropped.push(entry.id); },
    receiptContinuations: {
      resolve: () => ({}),
      apply: ({ commandId }) => { continued.push(commandId); return true; },
    },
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
      createNote: receiptAsyncAction(function (this: any, id: string) {
        this.notes[id] = { _id: id };
        return { stubId: id };
      }),
      _handleReceiptRejection: sync(function (this: any, _action: string, localResult: any) {
        delete this.items[localResult?.stubId];
        delete this.notes[localResult?.stubId];
        return ["items", "notes"];
      }),
    }),
    config,
    {
      retryDelays: [],
      storageWatchdogMs: 50_000,
      lockManager: null,
      ...(opts?.cap !== undefined ? { preBindWriteCap: opts.cap } : {}),
      ...(opts?.drainStorageTimeoutMs !== undefined ? { outboxDrainStorageTimeoutMs: opts.drainStorageTimeoutMs } : {}),
    },
  )(set, get, { setState: (partial: any) => { state = { ...state, ...partial }; } });
  state = wrapped;

  const sent: Array<{ action: string; args: any[]; result: any }> = [];
  const errors: Array<{ action: string; error: unknown }> = [];
  const outbox = new Map<string, OutboxEntry>();
  return {
    wrapped,
    dropped,
    continued,
    sent,
    errors,
    outbox,
    get state() { return state; },
    bindSettledDispatch(reply: (result: any) => unknown = () => ({})) {
      const gates: Array<{ resolve: () => void; reject: (error: unknown) => void }> = [];
      wrapped._setDispatch(async (a: string, args: any[], _patches: any, result: any) => {
        sent.push({ action: a, args, result });
        await new Promise<void>((resolve, reject) => gates.push({ resolve, reject }));
        return reply(result);
      });
      return gates;
    },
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

  it("stay in memory when the outbox binds and go out once, in order, with the writes made after it", async () => {
    const s = makeStore();
    s.wrapped.poke(A, "first");
    s.wrapped.poke(B, "second");
    s.bindOutbox();
    await sleep(10);
    expect(s.outbox.size).toBe(0);
    s.wrapped.poke(C, "third");
    await waitFor(() => s.outbox.size === 1);

    s.bindDispatch();
    await waitFor(() => s.sent.length === 3 && s.outbox.size === 0);
    s.wrapped._drainOutbox();
    await sleep(20);
    expect(sentOf(s)).toEqual([
      ["poke", A, "first"],
      ["poke", B, "second"],
      ["poke", C, "third"],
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
  it("sends it once and puts nothing in the outbox", async () => {
    const s = makeStore();
    s.wrapped.poke(A);
    const gates = s.bindHeldDispatch();
    await waitFor(() => s.sent.length === 1);
    s.bindOutbox();
    gates.shift()!();
    await sleep(20);
    s.wrapped._drainOutbox();
    await sleep(20);
    gates.forEach((release) => release());
    expect(s.outbox.size).toBe(0);
    expect(s.sent).toHaveLength(1);
  });

  it("does not wait on a wedged outbox to send the next queued write", async () => {
    const s = makeStore();
    s.wrapped.poke(A);
    s.wrapped.poke(B);
    const never = new Promise<void>(() => {});
    s.wrapped._setOutbox(
      () => never,
      () => never,
      async () => [],
    );
    s.bindDispatch();
    await waitFor(() => s.sent.length === 2);
    expect(sentOf(s).map(([, id]) => id)).toEqual([A, B]);
  });

});

describe("a write made while the account is not known", () => {
  it("is refused at once as permanent and never queued", async () => {
    const account = { id: null as string | null };
    const s = makeStore({ account });
    s.bindErrors();
    s.wrapped.poke(A, "no account");
    expect(s.errors.map((e) => e.error)).toEqual([expect.any(PreBindAccountUnknownError)]);
    expect(isPermanentDispatchError(s.errors[0]!.error)).toBe(true);
    expect(s.state.pending[`items:${A}`]).toBeUndefined();
    account.id = "user-2";
    s.bindDispatch();
    await sleep(20);
    expect(s.sent).toEqual([]);
  });
});

describe("a queued write when the account becomes unknown", () => {
  it("is discarded, not sent", async () => {
    const account = { id: "user-1" as string | null };
    const s = makeStore({ account });
    s.wrapped.poke(A);
    account.id = null;
    s.bindDispatch();
    await sleep(20);
    expect(s.sent).toEqual([]);
    expect(s.state.pending[`items:${A}`]).toBeUndefined();
  });
});

describe("a refused receipt command", () => {
  it("rolls back its stub when the cap refuses it", async () => {
    const s = makeStore({ cap: 1 });
    s.wrapped.poke(A);
    const refused = s.wrapped.createNote(B);
    expect(await outcome(refused)).toEqual({ error: expect.any(PreBindQueueFullError) });
    expect(s.state.notes[B]).toBeUndefined();
  });

  it("rolls back its stub when the queue is discarded", async () => {
    const s = makeStore();
    const discarded = s.wrapped.createNote(B);
    expect(s.state.notes[B]).toBeDefined();
    s.wrapped._clearRuntimeBindings();
    expect(await outcome(discarded)).toEqual({ error: expect.any(PreBindWriteDiscardedError) });
    expect(s.state.notes[B]).toBeUndefined();
  });

  it("rolls back its stub when its outbox row is too old to replay", async () => {
    const s = makeStore();
    s.bindErrors();
    s.wrapped.seed(B, "stub");
    const id = "d".repeat(32);
    s.outbox.set(id, {
      id,
      action: "createThing",
      args: [B],
      patches: undefined,
      result: { receiptActionVersion: 1, commandId: id, localResult: { stubId: B } },
      ts: Date.now() - 8 * 86_400_000,
      queuedAt: Date.now() - 8 * 86_400_000,
    } as OutboxEntry);
    s.bindOutbox();
    s.bindDispatch();
    await waitFor(() => s.outbox.size === 0);
    await sleep(10);
    expect(s.state.items[B]).toBeUndefined();
    expect(s.errors.map((e) => e.error)).toEqual([expect.any(OutboxTooStaleError)]);
    expect(s.sent).toEqual([]);
  });
});

describe("a drain whose re-queue fails in storage", () => {
  it("still sends the rows after it", async () => {
    const s = makeStore();
    const now = Date.now();
    for (const [id, ts] of [[A, now - 2], [B, now - 1]] as const) {
      s.outbox.set(id, { id, action: "poke", args: [id], patches: undefined, result: undefined, ts, queuedAt: ts } as OutboxEntry);
    }
    s.wrapped._setOutbox(
      async () => { throw new Error("disk unavailable"); },
      async (id: string) => { s.outbox.delete(id); },
      async () => [...s.outbox.values()].sort((a, b) => a.ts - b.ts),
    );
    s.bindDispatch((_action, _result) => {
      if (s.sent.length === 1) throw new Error("Try again later");
      return {};
    });
    await waitFor(() => s.sent.length === 2);
    expect(sentOf(s).map(([, id]) => id)).toEqual([A, B]);
  });
});

describe("discarding the queue", () => {
  it("writes nothing through the outgoing account's storage or replication tee", async () => {
    const s = makeStore();
    const writes: unknown[] = [];
    const teed: unknown[] = [];
    s.wrapped._setIDBWrite((patches: unknown) => { writes.push(patches); });
    s.wrapped._setActionTee((name: string) => { teed.push(name); });
    s.wrapped.seed(A, "server");
    s.wrapped.rename(A, "queued");
    await sleep(5);
    writes.length = 0;
    teed.length = 0;
    s.wrapped._clearRuntimeBindings();
    await sleep(5);
    expect(s.state.pending[`items:${A}:title`]).toBeUndefined();
    expect(writes).toEqual([]);
    expect(teed).toEqual([]);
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

const durableRow = (id: string, ts: number): OutboxEntry =>
  ({ id, action: "poke", args: [id], patches: undefined, result: undefined, ts, queuedAt: ts }) as OutboxEntry;

describe("a drain whose durable outbox fails or stalls", () => {
  it("sends the queued writes when the outbox load rejects, and keeps the boot gate closed", async () => {
    const s = makeStore();
    s.wrapped.poke(A);
    s.wrapped._setOutbox(
      async (entry: OutboxEntry) => { s.outbox.set(entry.id, entry); },
      async (id: string) => { s.outbox.delete(id); },
      async () => { throw new Error("database closed"); },
    );
    s.bindDispatch();
    await waitFor(() => s.sent.length === 1);
    await sleep(10);
    expect(s.wrapped._hasBootOutboxDrained()).toBe(false);
  });

  it("sends the queued writes when the outbox load hangs", async () => {
    const s = makeStore({ drainStorageTimeoutMs: 20 });
    s.wrapped.poke(A);
    s.wrapped._setOutbox(
      async (entry: OutboxEntry) => { s.outbox.set(entry.id, entry); },
      async (id: string) => { s.outbox.delete(id); },
      () => new Promise<OutboxEntry[]>(() => {}),
    );
    s.bindDispatch();
    await waitFor(() => s.sent.length === 1);
    await sleep(60);
    expect(s.wrapped._hasBootOutboxDrained()).toBe(false);
  });

  it("sends the queued writes after a durable row whose removal hangs, and never sends that row again", async () => {
    const s = makeStore({ drainStorageTimeoutMs: 20 });
    s.wrapped.poke(A);
    s.outbox.set(C, durableRow(C, Date.now() - 1000));
    s.wrapped._setOutbox(
      async (entry: OutboxEntry) => { s.outbox.set(entry.id, entry); },
      () => new Promise<void>(() => {}),
      async () => [...s.outbox.values()].sort((a, b) => a.ts - b.ts),
    );
    s.bindDispatch();
    await waitFor(() => s.sent.length === 2);
    s.wrapped._drainOutbox();
    await sleep(60);
    expect(sentOf(s).map(([, id]) => id)).toEqual([C, A]);
  });

  it("sends the queued writes after a durable row whose re-queue hangs", async () => {
    const s = makeStore({ drainStorageTimeoutMs: 20 });
    s.wrapped.poke(A);
    s.outbox.set(C, durableRow(C, Date.now() - 1000));
    s.wrapped._setOutbox(
      () => new Promise<void>(() => {}),
      async (id: string) => { s.outbox.delete(id); },
      async () => [...s.outbox.values()].sort((a, b) => a.ts - b.ts),
    );
    s.bindDispatch((_action, _result) => {
      if (s.sent.length === 1) throw new Error("Try again later");
      return {};
    });
    await waitFor(() => s.sent.length >= 2);
    expect(sentOf(s).slice(0, 2).map(([, id]) => id)).toEqual([C, A]);
  });
});

describe("a queued write that leaves memory while it is on the wire", () => {
  it("never goes into the durable outbox when its send then fails", async () => {
    const s = makeStore();
    s.wrapped.poke(A);
    s.bindOutbox();
    const gates = s.bindSettledDispatch();
    await waitFor(() => gates.length === 1);
    s.wrapped._discardPreBindWrites();
    gates.shift()!.reject(new Error("Try again later"));
    await sleep(20);
    expect(s.outbox.size).toBe(0);
  });

  it("is never removed through the durable outbox when its send succeeds", async () => {
    const s = makeStore();
    const removed: string[] = [];
    s.wrapped.poke(A);
    s.wrapped._setOutbox(
      async (entry: OutboxEntry) => { s.outbox.set(entry.id, entry); },
      async (id: string) => { removed.push(id); s.outbox.delete(id); },
      async () => [...s.outbox.values()].sort((a, b) => a.ts - b.ts),
    );
    const gates = s.bindSettledDispatch();
    await waitFor(() => gates.length === 1);
    s.wrapped._discardPreBindWrites();
    gates.shift()!.resolve();
    await sleep(20);
    expect(removed).toEqual([]);
  });
});

describe("a queued write discarded while the drain runs", () => {
  it("is not sent when its turn comes", async () => {
    const s = makeStore();
    s.wrapped.poke(A);
    s.wrapped.poke(B);
    const gates = s.bindSettledDispatch();
    await waitFor(() => gates.length === 1);
    s.wrapped._discardPreBindWrites();
    gates.shift()!.resolve();
    await sleep(20);
    expect(sentOf(s).map(([, id]) => id)).toEqual([A]);
  });

  it("is not acknowledged when its receipt comes back", async () => {
    const s = makeStore();
    const pending = s.wrapped.createThing(B);
    const gates = s.bindSettledDispatch((result) => ({
      commandId: result.commandId,
      status: "acknowledged",
      result: { _id: C },
    }));
    await waitFor(() => gates.length === 1);
    s.wrapped._discardPreBindWrites();
    gates.shift()!.resolve();
    expect(await outcome(pending)).toEqual({ error: expect.any(PreBindWriteDiscardedError) });
    await sleep(20);
    expect(s.continued).toEqual([]);
  });

  it("is not dropped a second time when its send is refused", async () => {
    const s = makeStore();
    s.wrapped.poke(A);
    const gates = s.bindSettledDispatch();
    await waitFor(() => gates.length === 1);
    s.wrapped._discardPreBindWrites();
    gates.shift()!.reject(new Error("Uncaught Error: refused"));
    await sleep(20);
    expect(s.dropped).toEqual([]);
  });
});

describe("order after the outbox binds while queued writes remain", () => {
  it("sends a write with no shared cell after the queued writes, through the outbox", async () => {
    const s = makeStore();
    s.wrapped.poke(A);
    s.bindOutbox();
    const gates = s.bindHeldDispatch();
    await waitFor(() => s.sent.length === 1);
    s.wrapped.note(B);
    await sleep(20);
    expect(s.sent.map((d) => d.action)).toEqual(["poke"]);
    expect(s.outbox.size).toBe(1);
    gates.shift()!();
    await waitFor(() => s.sent.length === 2);
    gates.shift()!();
    await waitFor(() => s.outbox.size === 0);
    expect(s.sent.map((d) => d.action)).toEqual(["poke", "note"]);
  });
});

describe("the boot gate", () => {
  it("stays closed after a drain that had no durable outbox to read", async () => {
    const s = makeStore();
    s.wrapped.poke(A);
    s.bindDispatch();
    await waitFor(() => s.sent.length === 1);
    await sleep(10);
    expect(s.wrapped._hasBootOutboxDrained()).toBe(false);
  });

  it("opens after a drain that read an empty durable outbox", async () => {
    const s = makeStore();
    s.wrapped.poke(A);
    s.bindOutbox();
    s.bindDispatch();
    await waitFor(() => s.sent.length === 1);
    await sleep(10);
    expect(s.wrapped._hasBootOutboxDrained()).toBe(true);
  });
});

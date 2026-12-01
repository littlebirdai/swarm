import { UnreadableCopy } from "./opfs-copy";
import { afterEach, expect, test } from "bun:test";
import {
  driverFor,
  epoch,
  ownershipHarness,
  until,
} from "./__tests__/ownership-harness";
import { CACHE_OWNER_LOCK } from "./cache-locks";
import { epochId, epochLockName } from "./protocol";
import { openSchema } from "./schema";

let h = ownershipHarness();
afterEach(() => {
  h.close();
  h = ownershipHarness();
});

test("cold and warm boot share one owner record and the same file", async () => {
  const first = h.join("first");
  const boot = first.ensureActiveEpoch();
  expect(first.ensureActiveEpoch()).toBe(boot);
  const published = await boot;
  expect(published).toMatchObject({
    principal: "A",
    accountEpoch: 1,
    generation: 1,
    copyLineage: 1,
  });
  await until(() => first.holdsLock());
  const peer = h.join("peer");
  expect(await peer.ensureActiveEpoch()).toEqual(published);
  await until(() => peer.snapshot().kind === "ready");
  expect(peer.snapshot()).toMatchObject({ role: "peer" });
  expect(h.mutations).toHaveLength(1);
  if (!published) throw new Error("Epoch missing");
  expect(await peer.send(published, "A", "ping", {})).toMatchObject({
    epochId: epochId(published),
  });
});

test("rotation quiesces another worker, copies its whole file and publishes only after preparation", async () => {
  const owner = h.join("owner");
  const attachments: string[] = [];
  const peer = h.join("peer", {
    onAttachment: (change) => attachments.push(change),
  });
  const old = await owner.ensureActiveEpoch();
  if (!old) throw new Error("Epoch missing");
  await until(() => owner.holdsLock());
  await peer.ensureActiveEpoch();
  await until(() => peer.snapshot().kind === "ready");
  const file = h.files.get(epochId(old));
  file?.exec(`INSERT INTO meta VALUES
    ('synclog:v1:kept', '{"generationId":"${epochId(old)}","cursor":43}'),
    ('synclog:v1:stale', '{"generationId":"different"}'),
    ('scopeTombstones', '{"a":true}'),
    ('scopeDeferredRemovals', '{"b":true}');
    INSERT INTO collection_rows VALUES ('comments', 'commentstub-1', NULL, '{"body":"unsent"}');`);
  const preparing = Promise.withResolvers<void>();
  h.hooks.beforeCopy = () => preparing.promise;
  peer.handleEpochFailure(old);
  await until(() => h.copies.length === 1);
  expect(h.published()).toEqual(old);
  expect(owner.snapshot().kind).toBe("quiesced");
  expect(h.held.has(epochLockName(old))).toBe(true);
  expect(h.eventLog.indexOf(`terminate ${epochId(old)}`)).toBeLessThan(
    h.eventLog.indexOf("copy v116-a1-g2"),
  );
  await expect(owner.send(old, "A", "ping", {})).rejects.toThrow(
    "stopped serving",
  );
  preparing.resolve();
  await until(() => peer.holdsLock() && owner.snapshot().kind === "ready");
  const next = h.published();
  expect(next).toMatchObject({ generation: 2, copyLineage: 1 });
  expect(attachments).toEqual(["initial", "copied"]);
  const copy = h.files.get("v116-a1-g2");
  expect(copy?.query("SELECT key, value FROM meta ORDER BY key").all()).toEqual(
    [
      { key: "scopeDeferredRemovals", value: '{"b":true}' },
      { key: "scopeTombstones", value: '{"a":true}' },
      {
        key: "synclog:v1:kept",
        value: '{"generationId":"v116-a1-g2","cursor":43}',
      },
    ],
  );
  expect(copy?.query("SELECT id FROM collection_rows").all()).toEqual([
    { id: "commentstub-1" },
  ]);
});

test("an owner read after both stores disappear skips an orphaned generation", async () => {
  h.orphan(epoch(4, 1, "another-account"));
  const client = h.join("client");
  expect(await client.ensureActiveEpoch()).toMatchObject({
    generation: 5,
    copyLineage: 5,
  });
});

test("a same-account reset after IndexedDB loss increments the persisted account epoch", async () => {
  h.seed(null, epoch(4, 10));
  const client = h.join("client");
  client.purge({ kind: "reset", principal: "A" });
  await until(() => client.holdsLock());
  expect(h.owned()).toEqual({ principal: "A", accountEpoch: 11 });
  expect(h.published()).toMatchObject({ accountEpoch: 11, generation: 1 });
});

test("a blocked first owner transaction is aborted and cannot commit after timeout", async () => {
  const delay = Promise.withResolvers<void>();
  let attempted: AbortSignal | undefined;
  h.hooks.beforeDecision = async (signal) => {
    attempted = signal;
    await delay.promise;
  };
  const client = h.join("client", { ownerTimeoutMs: 20 });
  expect(await client.ensureActiveEpoch()).toBeNull();
  expect(client.snapshot()).toMatchObject({
    kind: "memoryOnly",
    reason: "idbBlocked",
  });
  expect(attempted?.aborted).toBe(true);
  expect(h.held.has(CACHE_OWNER_LOCK)).toBe(false);
  delay.resolve();
  await Bun.sleep(0);
  expect(h.owned()).toBeNull();
});

test("the token recheck runs after the journal scans and fences the old account", async () => {
  const delay = Promise.withResolvers<void>();
  let entered = false;
  h.hooks.beforeDecision = async () => {
    entered = true;
    await delay.promise;
  };
  const client = h.join("client");
  void client.ensureActiveEpoch();
  await until(() => entered);
  h.setToken({ principal: "B", state: "named" }, "tokenChanged");
  delay.resolve();
  await until(() => client.holdsLock());
  expect(h.mutations.map(({ record }) => record.principal)).toEqual(["B"]);
  expect(h.published()?.principal).toBe("B");
});

test("tokenHold stops I/O and keeps store memory until the token returns", async () => {
  const clears: boolean[] = [];
  const client = h.join("client", {
    onAccountClear: (keep) => clears.push(keep),
  });
  const active = await client.ensureActiveEpoch();
  if (!active) throw new Error("Epoch missing");
  await until(() => client.holdsLock());
  h.setToken({ principal: "A", state: "unreadable" }, "tokenHeld");
  expect(client.snapshot().kind).toBe("tokenHold");
  await expect(client.send(active, "A", "ping", {})).rejects.toThrow();
  expect(clears).toEqual([]);
  h.setToken({ principal: "A", state: "named" }, "tokenReleased");
  await until(() => client.holdsLock());
  expect(h.published()).toEqual(active);
});

test("deleting the epoch key copies the highest readable generation and keeps unsent rows", async () => {
  const client = h.join("client");
  const active = await client.ensureActiveEpoch();
  if (!active) throw new Error("Epoch missing");
  await until(() => client.holdsLock());
  h.files.get(epochId(active))
    ?.exec(`INSERT INTO meta VALUES ('scopeTombstones', '{"a":true}');
    INSERT INTO collection_rows VALUES ('comments', 'unsent', NULL, '{}');`);
  h.orphan(epoch(4));
  h.clearStorage();
  expect(client.snapshot().kind).toBe("ownerRead");
  await until(() => client.holdsLock());
  expect(h.published()).toMatchObject({ generation: 5, copyLineage: 1 });
  expect(h.copies).toEqual(["v116-a1-g5", "v116-a1-g5"]);
  const file = h.files.get("v116-a1-g5");
  expect(file?.query("SELECT id FROM collection_rows").all()).toEqual([
    { id: "unsent" },
  ]);
  expect(file?.query("SELECT key FROM meta").all()).toEqual([
    { key: "scopeTombstones" },
  ]);
});

test("warm spare ignores work until claim and an OPFS failure still records the owner", async () => {
  const spare = h.join("spare", { warmSpare: true, directories: null });
  expect(await spare.ensureActiveEpoch()).toBeNull();
  expect(h.owned()).toBeNull();
  spare.claim();
  await until(() => spare.snapshot().kind === "memoryOnly");
  expect(spare.snapshot()).toMatchObject({ reason: "opfs" });
  expect(h.owned()).toEqual({ principal: "A", accountEpoch: 1 });
  expect(h.published()).toBeNull();
});

test("a newer schema is never overwritten even when IndexedDB has been cleared", async () => {
  const newer = { ...epoch(), schemaVersion: 117 };
  h.seed(null, newer);
  const client = h.join("client");
  await client.ensureActiveEpoch();
  expect(client.snapshot()).toMatchObject({
    kind: "memoryOnly",
    reason: "schemaNewer",
  });
  expect(h.published()).toEqual(newer);
});

test("an epoch write error leaves the committed owner available to the journal", async () => {
  h.hooks.failWrite = true;
  const client = h.join("client");
  await client.ensureActiveEpoch();
  expect(client.snapshot()).toMatchObject({
    kind: "memoryOnly",
    reason: "epochStore",
  });
  expect(h.owned()?.principal).toBe("A");
  expect(h.published()).toBeNull();
});

test("pagehide detaches an owner and resume reopens the published file", async () => {
  const client = h.join("client");
  const initial = await client.ensureActiveEpoch();
  await until(() => client.holdsLock());
  client.visibilityHidden();
  expect(client.holdsLock()).toBe(true);
  await client.pagehide();
  expect(client.snapshot().kind).toBe("cold");
  client.resume();
  await until(() => client.holdsLock());
  expect(client.activeEpoch()).toEqual(initial);
});

test("the second owner read blocks service when the owner record moved", async () => {
  const client = h.join("client");
  const delayed = Promise.withResolvers<void>();
  let confirming = false;
  h.hooks.readOwner = async () => {
    confirming = true;
    await delayed.promise;
  };
  const active = await client.ensureActiveEpoch();
  if (!active) throw new Error("Epoch missing");
  await until(() => confirming);
  expect(client.holdsLock()).toBe(false);
  expect(client.snapshot().kind).toBe("workerOpening");
  h.seed({ principal: "B", accountEpoch: 5 }, active);
  delayed.resolve();
  await until(() => client.holdsLock());
  expect(client.activeEpoch()).toMatchObject({
    principal: "A",
    accountEpoch: 6,
  });
});

test("pagehide aborts the first owner transaction before releasing the lock", async () => {
  const delayed = Promise.withResolvers<void>();
  let attempt: AbortSignal | undefined;
  h.hooks.beforeDecision = async (signal) => {
    attempt = signal;
    await delayed.promise;
  };
  const client = h.join("client");
  const boot = client.ensureActiveEpoch();
  await until(() => Boolean(attempt));
  await client.pagehide();
  expect(attempt?.aborted).toBe(true);
  expect(client.snapshot().kind).toBe("cold");
  delayed.resolve();
  expect(await boot).toBeNull();
  expect(h.owned()).toBeNull();
});

test("an account switch cancels an unpublished copy and removes its target", async () => {
  const client = h.join("client");
  const published = await client.ensureActiveEpoch();
  if (!published) throw new Error("Epoch missing");
  await until(() => client.holdsLock());
  const delayed = Promise.withResolvers<void>();
  h.hooks.beforeCopy = () => delayed.promise;
  client.handleEpochFailure(published);
  await until(() => h.copies.length === 1);
  h.setToken({ principal: "B", state: "named" }, "tokenChanged", "own");
  delayed.resolve();
  await until(
    () => client.holdsLock() && client.activeEpoch()?.principal === "B",
  );
  expect(h.eventLog).toContain("remove v116-a1-g2");
  expect(h.eventLog).not.toContain("publish v116-a1-g2");
});

test("an abandoned rotation releases the owner lock and a quiesced peer resumes", async () => {
  const owner = h.join("owner", { copyTimeoutMs: 15, workerTimeoutMs: 50 });
  const peer = h.join("peer");
  const published = await owner.ensureActiveEpoch();
  if (!published) throw new Error("Epoch missing");
  await until(() => owner.holdsLock());
  await peer.ensureActiveEpoch();
  await until(() => peer.snapshot().kind === "ready");
  h.hooks.beforeCopy = () => new Promise<void>(() => {});
  owner.handleEpochFailure(published);
  await until(() => peer.holdsLock());
  await until(() => owner.snapshot().kind === "memoryOnly");
  expect(h.published()).toEqual(published);
});

test("an own sign-out records the tombstone even while localStorage reads fail", async () => {
  const client = h.join("client");
  await client.ensureActiveEpoch();
  await until(() => client.holdsLock());
  h.setToken({ principal: null, state: "unreadable" }, "tokenChanged", "own");
  await until(() => client.snapshot().kind === "tokenHold");
  expect(h.owned()).toEqual({ principal: null, accountEpoch: 2 });
  expect(h.published()).toMatchObject({ principal: null, accountEpoch: 2 });
  h.setToken({ principal: null, state: "absent" }, "tokenReleased");
  await until(() => client.snapshot().kind === "signedOut");
  expect(h.owned()).toEqual({ principal: null, accountEpoch: 2 });
  expect(h.published()).toMatchObject({ principal: null, accountEpoch: 2 });
});

test("a journal open rejection leaves the SQLite file unpublished", async () => {
  const client = h.join("client", {
    journal: {
      async read() {
        throw new Error("IndexedDB is unavailable");
      },
      async update() {
        throw new Error("IndexedDB is unavailable");
      },
    },
  });
  expect(await client.ensureActiveEpoch()).toBeNull();
  expect(client.snapshot()).toMatchObject({
    kind: "memoryOnly",
    reason: "idbUnavailable",
  });
  expect(h.published()).toBeNull();
});

test("a peer follows a same-account reset and clears its attached account once", async () => {
  const clears: boolean[] = [];
  const owner = h.join("owner");
  const peer = h.join("peer", { onAccountClear: (keep) => clears.push(keep) });
  await owner.ensureActiveEpoch();
  await until(() => owner.holdsLock());
  await peer.ensureActiveEpoch();
  await until(() => peer.snapshot().kind === "ready");
  owner.purge({ kind: "reset", principal: "A" });
  await until(
    () =>
      peer.activeEpoch()?.accountEpoch === 2 &&
      peer.snapshot().kind === "ready",
  );
  expect(clears).toEqual([true]);
  expect(h.mutations.map(({ record }) => record.accountEpoch)).toEqual([1, 2]);
});

test("a purge coalesces competing requests to the running request and the latest request", async () => {
  const client = h.join("client");
  await client.ensureActiveEpoch();
  await until(() => client.holdsLock());
  const gate = Promise.withResolvers<void>();
  let inside = false;
  h.hooks.beforeDecision = async () => {
    inside = true;
    await gate.promise;
  };
  client.purge({ kind: "reset", principal: "A" });
  await until(() => inside);
  client.purge({ kind: "reset", principal: "A" });
  client.purge({ kind: "reset", principal: "A" });
  gate.resolve();
  await until(
    () => client.holdsLock() && client.activeEpoch()?.accountEpoch === 3,
  );
  expect(h.mutations.map(({ record }) => record.accountEpoch)).toEqual([
    1, 2, 3,
  ]);
});

test("an account purge cancels a drain that has an unsettled flush", async () => {
  const flush = Promise.withResolvers<void>();
  const client = h.join("client", { flushBeforeDetach: () => flush.promise });
  const before = await client.ensureActiveEpoch();
  if (!before) throw new Error("Epoch missing");
  await until(() => client.holdsLock());
  const hiding = client.pagehide();
  expect(client.snapshot().kind).toBe("draining");
  h.setToken({ principal: "B", state: "named" }, "tokenChanged", "own");
  await until(() => client.activeEpoch()?.principal === "B");
  expect(h.eventLog).toContain(`terminate ${epochId(before)}`);
  flush.resolve();
  await hiding;
  expect(client.activeEpoch()?.principal).toBe("B");
  h.setToken({ principal: "B", state: "unreadable" }, "tokenHeld");
  expect(client.snapshot().kind).toBe("tokenHold");
});

test("a warm spare cannot purge or observe a sibling account change until claim", async () => {
  const current = h.join("current");
  const spare = h.join("warm-spare", { warmSpare: true });
  await current.ensureActiveEpoch();
  await until(() => current.holdsLock());
  spare.purge({ kind: "reset", principal: "A" });
  h.setToken({ principal: "B", state: "named" }, "tokenChanged");
  await until(
    () => current.holdsLock() && current.activeEpoch()?.principal === "B",
  );
  expect(spare.snapshot().kind).toBe("warmSpare");
  expect(h.mutations).toHaveLength(2);
  spare.claim();
  await until(() => spare.snapshot().kind === "ready");
  expect(spare.activeEpoch()?.principal).toBe("B");
  expect(spare.holdsLock()).toBe(false);
});

const protectedId = "p".repeat(32);
const capturedReset = {
  convexCollections: ["tasks"],
  protectedRows: [{ collection: "tasks", id: protectedId }],
  capture: [
    { collection: "tasks", id: "unsent", timestamp: null, value: "{}" },
  ],
};

test.each(["missing epoch", "invalid copy", "valid copy"] as const)(
  "reset prepares its captured rows before publication for %s",
  async (mode) => {
    const source = { ...epoch(5), copyLineage: 5 };
    h.seed(
      { principal: "A", accountEpoch: 1 },
      mode === "missing epoch" ? null : source,
    );
    h.orphan(source);
    if (mode === "valid copy") {
      const db = h.files.get(epochId(source))!;
      openSchema(driverFor(db), false, source.schemaVersion);
      const insert = db.prepare(
        "INSERT INTO collection_rows VALUES ('tasks', ?, NULL, ?)",
      );
      insert.run(protectedId, '{"label":"protected"}');
      insert.run("d".repeat(32), '{"label":"discard"}');
    }
    const client = h.join("client", {
      prepareReset: async () => capturedReset,
    });
    client.purge({ kind: "reset", principal: "A" });
    await until(() => h.published()?.accountEpoch === 2);
    expect(h.published()).toMatchObject({ generation: 1, copyLineage: 1 });
    const file = h.files.get("v116-a2-g1");
    expect(
      file?.query("SELECT id, value FROM collection_rows ORDER BY id").all(),
    ).toEqual([
      ...(mode === "valid copy"
        ? [{ id: protectedId, value: '{"label":"protected"}' }]
        : []),
      { id: "unsent", value: "{}" },
    ]);
    expect(h.eventLog.indexOf("terminate v116-a2-g1")).toBeLessThan(
      h.eventLog.indexOf("publish v116-a2-g1"),
    );
  },
);

test("an unhealthy desktop panel rediscovers without rotating or acquiring a lock", async () => {
  const owner = h.join("owner");
  const panel = h.join("panel", { panel: true, workerTimeoutMs: 25 });
  const active = await owner.ensureActiveEpoch();
  if (!active) throw new Error("Epoch missing");
  await until(() => owner.holdsLock());
  await panel.ensureActiveEpoch();
  await until(() => panel.snapshot().kind === "ready");
  const closing = owner.close();
  panel.handleEpochFailure(active);
  expect(panel.snapshot().kind).toBe("workerOpening");
  await closing;
  await until(() => panel.snapshot().kind === "memoryOnly");
  expect(panel.snapshot()).toMatchObject({ reason: "panelNoOwner" });
  expect(h.copies).toEqual([]);
  expect(
    h.eventLog.filter((event) => event === `lock ${epochLockName(active)}`),
  ).toHaveLength(1);
});

test("sign-in boots from signed out and ignores cold, and signed out ignores reset and sign-out requests", async () => {
  h.setToken({ principal: null, state: "absent" }, "tokenChanged");
  const cold = h.join("cold");
  const client = h.join("signed-out");
  await client.ensureActiveEpoch();
  client.purge({ kind: "reset", principal: "A" });
  client.purge({ kind: "signOut", principal: null });
  expect(client.snapshot().kind).toBe("signedOut");
  const active = epoch(2, 5);
  h.seed({ principal: "A", accountEpoch: 5 }, active);
  h.setToken({ principal: "A", state: "named" }, "tokenChanged", "own");
  expect(cold.snapshot().kind).toBe("cold");
  await until(() => client.holdsLock());
  expect(h.published()).toEqual(active);
  expect(h.mutations).toHaveLength(0);
});

test.each(["signOut", "switch", "reset"] as const)(
  "a sibling token swap inside %s preserves the new principal's journal",
  async (kind) => {
    const committed: string[] = [];
    const client = h.join("client", {
      onPurgeCommitted: (request) => committed.push(request.kind),
    });
    await client.ensureActiveEpoch();
    await until(() => client.holdsLock());
    const release = Promise.withResolvers<void>();
    let scanned = false;
    h.hooks.beforeDecision = async () => {
      scanned = true;
      await release.promise;
    };
    client.purge({ kind, principal: "A" });
    await until(() => scanned);
    h.setToken({ principal: "B", state: "named" }, "tokenChanged");
    expect(client.snapshot().kind).toBe("purging");
    h.hooks.beforeDecision = undefined;
    release.resolve();
    await until(
      () => client.holdsLock() && client.activeEpoch()?.principal === "B",
    );
    expect(h.owned()).toEqual({ principal: "B", accountEpoch: 2 });
    expect(committed).toEqual(kind === "reset" ? [] : [kind]);
    expect(h.mutations.map(({ record }) => record.principal)).toEqual([
      "A",
      "B",
    ]);
  },
);

test.each(["opfs", "schemaNewer", "epochStore"] as const)(
  "memory fallback tracks the resolved account after %s",
  async (reason) => {
    const stored = epoch(1, 6);
    h.seed(
      { principal: "A", accountEpoch: 6 },
      reason === "schemaNewer" ? { ...stored, schemaVersion: 117 } : stored,
    );
    if (reason === "epochStore") h.hooks.failRead = true;
    const clears: boolean[] = [];
    const client = h.join("client", {
      ...(reason === "opfs" ? { directories: null } : {}),
      onAccountClear: (keep) => clears.push(keep),
    });
    await client.ensureActiveEpoch();
    expect(client.snapshot()).toMatchObject({
      kind: "memoryOnly",
      reason,
      attachedAccount: { principal: "A", accountEpoch: 6 },
    });
    h.epochChanged({ ...stored, schemaVersion: 118 });
    await client.pagehide();
    expect(client.snapshot()).toMatchObject({ kind: "memoryOnly", reason });
    h.hooks.failRead = false;
    h.seed({ principal: "A", accountEpoch: 7 }, h.published());
    h.epochChanged(epoch(1, 7));
    await until(() => client.snapshot().attachedAccount?.accountEpoch === 7);
    expect(clears).toEqual([true]);
  },
);

test("owner read ignores epoch storage changes while the journal transaction is pending", async () => {
  const client = h.join("client");
  const release = Promise.withResolvers<void>();
  let signal: AbortSignal | undefined;
  h.hooks.beforeDecision = async (attempt) => {
    signal = attempt;
    await release.promise;
  };
  const boot = client.ensureActiveEpoch();
  await until(() => Boolean(signal));
  h.epochChanged({ ...epoch(), schemaVersion: 117 });
  h.clearStorage();
  expect(signal?.aborted).toBe(false);
  release.resolve();
  expect(await boot).not.toBeNull();
});

test("rotation rechecks the durable owner before quiescing or copying", async () => {
  const client = h.join("client");
  const active = await client.ensureActiveEpoch();
  if (!active) throw new Error("Epoch missing");
  await until(() => client.holdsLock());
  h.seed({ principal: "B", accountEpoch: 3 }, active);
  client.handleEpochFailure(active);
  await until(
    () => client.holdsLock() && client.activeEpoch()?.accountEpoch === 4,
  );
  expect(h.copies).toEqual([]);
  expect(h.channelMessages).not.toContainEqual(
    expect.objectContaining({ type: "quiesce" }),
  );
});

test("a transient copy write fails once, then retries the copy with the same lineage", async () => {
  const client = h.join("client", { canPrepareEmpty: () => true });
  const active = await client.ensureActiveEpoch();
  if (!active) throw new Error("Epoch missing");
  await until(() => client.holdsLock());
  h.hooks.beforeCopy = async () => {
    if (h.copies.length === 1) throw new Error("transient write failure");
  };
  client.handleEpochFailure(active);
  await until(
    () => client.holdsLock() && client.activeEpoch()?.generation === 2,
  );
  expect(h.copies).toHaveLength(2);
  expect(h.published()).toMatchObject({ copyLineage: 1 });
});

test.each(["worker-closing", "worker-epoch-failed"] as const)(
  "a %s event during the second owner read cancels readiness",
  async (type) => {
    const client = h.join("client");
    const gate = Promise.withResolvers<void>();
    let read: AbortSignal | undefined;
    h.hooks.readOwner = async (signal) => {
      read ??= signal;
      await gate.promise;
    };
    const active = await client.ensureActiveEpoch();
    if (!active) throw new Error("Epoch missing");
    await until(() => Boolean(read));
    const id = epochId(active);
    h.workerEvents
      .get(id)
      ?.receive({ type, epochId: id, workerId: `worker:${id}` });
    expect(read?.aborted).toBe(true);
    expect(client.snapshot().kind).toBe("rotating");
    gate.resolve();
    await until(
      () => client.holdsLock() && client.activeEpoch()?.generation === 2,
    );
  },
);

test("a rotation-promoted worker crash finishes a drain even with a stalled flush", async () => {
  const gate = Promise.withResolvers<void>();
  const client = h.join("client", { flushBeforeDetach: () => gate.promise });
  const active = await client.ensureActiveEpoch();
  if (!active) throw new Error("Epoch missing");
  await until(() => client.holdsLock());
  client.handleEpochFailure(active);
  await until(
    () => client.holdsLock() && client.activeEpoch()?.generation === 2,
  );
  const closing = client.close();
  expect(client.snapshot().kind).toBe("draining");
  h.workerEvents.get("v116-a1-g2")?.crash("worker crashed");
  expect(client.snapshot().kind).toBe("closed");
  gate.resolve();
  await closing;
});

test("a token resolve timeout enters tokenHold when no token is known", async () => {
  h.setToken({ principal: null, state: "absent" }, "tokenChanged");
  h.hooks.resolve = () => new Promise(() => {});
  const client = h.join("client", { ownerTimeoutMs: 15 });
  await client.ensureActiveEpoch();
  expect(client.snapshot().kind).toBe("tokenHold");
});

test("currentEpoch returns null while localStorage is inaccessible", () => {
  h.hooks.failRead = true;
  const client = h.join("client");
  expect(client.currentEpoch()).toBeNull();
});

test("a peer closes immediately without flushing an owner drain", async () => {
  const owner = h.join("owner");
  const peer = h.join("peer", {
    flushBeforeDetach: async () => {
      throw new Error("Peer drain");
    },
  });
  await owner.ensureActiveEpoch();
  await until(() => owner.holdsLock());
  await peer.ensureActiveEpoch();
  await until(() => peer.snapshot().kind === "ready");
  peer.close();
  expect(peer.snapshot().kind).toBe("closed");
});

test.each([true, false])(
  "a corrupt copy uses the empty-file fallback only for the sync host (%s)",
  async (host) => {
    const client = h.join("client", {
      canPrepareEmpty: () => host,
      fallbackTimeoutMs: 40,
    });
    const active = await client.ensureActiveEpoch();
    if (!active) throw new Error("Epoch missing");
    await until(() => client.holdsLock());
    h.hooks.beforeCopy = async () => {
      throw new UnreadableCopy("Corrupt source");
    };
    client.handleEpochFailure(active);
    if (host) {
      await until(
        () => client.holdsLock() && client.activeEpoch()?.generation === 2,
      );
      expect(h.published()).toMatchObject({ generation: 2, copyLineage: 2 });
    } else {
      await until(() => client.snapshot().kind === "memoryOnly");
      expect(client.snapshot()).toMatchObject({ reason: "opfs" });
      expect(h.published()).toEqual(active);
    }
    expect(h.copies).toHaveLength(1);
  },
);

test("a quota error in rotation leaves the source published and removes the target", async () => {
  const client = h.join("client", { canPrepareEmpty: () => true });
  const active = await client.ensureActiveEpoch();
  if (!active) throw new Error("Epoch missing");
  await until(() => client.holdsLock());
  h.hooks.beforeCopy = async () => {
    throw new DOMException("Disk full", "QuotaExceededError");
  };
  client.handleEpochFailure(active);
  await until(() => client.snapshot().kind === "memoryOnly");
  expect(client.snapshot()).toMatchObject({ reason: "opfsQuota" });
  expect(h.published()).toEqual(active);
  expect(h.eventLog).toContain("remove v116-a1-g2");
});

test.each(["epochStore", "idbBlocked", "idbUnavailable"] as const)(
  "purge exits to %s without publishing on failure",
  async (reason) => {
    const client = h.join("client", { ownerTimeoutMs: 20 });
    const active = await client.ensureActiveEpoch();
    if (!active) throw new Error("Epoch missing");
    await until(() => client.holdsLock());
    if (reason === "epochStore") h.hooks.failWrite = true;
    else if (reason === "idbUnavailable")
      h.hooks.beforeDecision = async () => {
        throw new Error("Journal closed");
      };
    else h.hooks.beforeDecision = () => new Promise(() => {});
    await client.purge({ kind: "reset", principal: "A" });
    expect(client.snapshot()).toMatchObject({ kind: "memoryOnly", reason });
    expect(h.published()).toEqual(active);
    expect(h.owned()?.accountEpoch).toBe(reason === "epochStore" ? 2 : 1);
  },
);

test("a ready owner enters memory when its worker reports missing OPFS", async () => {
  const setup = ownershipHarness();
  try {
    const client = setup.join("window");
    await client.ensureActiveEpoch();
    await until(() => client.holdsLock());
    const current = client.currentEpoch()!;
    const id = epochId(current);
    const worker = setup.workerEvents.get(id)!;
    worker.receive({
      type: "worker-opfs-missing",
      workerId: "another-worker",
      epochId: id,
      error: "Missing required OPFS APIs",
    });
    expect(client.holdsLock()).toBe(true);
    worker.receive({
      type: "worker-opfs-missing",
      workerId: `worker:${id}`,
      epochId: id,
      error: "Missing required OPFS APIs",
    });
    expect(client.snapshot()).toMatchObject({
      kind: "memoryOnly",
      reason: "opfs",
      attachedAccount: current,
    });
  } finally {
    setup.close();
  }
});

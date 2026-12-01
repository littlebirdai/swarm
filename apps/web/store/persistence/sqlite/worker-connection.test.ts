import { afterEach, expect, test } from "bun:test";
import { epoch, ownershipHarness, until } from "./__tests__/ownership-harness";
import { CACHE_OWNER_LOCK } from "./cache-locks";
import { epochId, epochLockName } from "./protocol";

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

test("deleting the epoch key stops service and allocates a fresh directory", async () => {
  const client = h.join("client");
  await client.ensureActiveEpoch();
  await until(() => client.holdsLock());
  h.clearStorage();
  expect(client.snapshot().kind).toBe("ownerRead");
  await until(() => client.holdsLock());
  expect(h.published()).toMatchObject({ generation: 2, copyLineage: 2 });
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

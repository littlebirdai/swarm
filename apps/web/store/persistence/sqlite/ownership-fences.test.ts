import { afterEach, expect, test } from "bun:test";
import {
  driverFor,
  epoch,
  ownershipHarness,
  until,
} from "./__tests__/ownership-harness";
import { CACHE_OWNER_LOCK } from "./cache-locks";
import { epochId, epochLockName, type ResetPreparation } from "./protocol";
import { openSchema } from "./schema";
import { openWorkerSession } from "./worker-session";

let h = ownershipHarness();
afterEach(() => {
  h.close();
  h = ownershipHarness();
});

const reset = { kind: "reset", principal: "A" } as const;
const capture: ResetPreparation["capture"] = [
  { collection: "tasks", id: "draft", timestamp: null, value: "{}" },
];

test("a purge that committed B enters memory with B attached and keeps B's memory", async () => {
  const clears: boolean[] = [];
  const client = h.join("window", {
    directories: null,
    onAccountClear: (keep) => clears.push(keep),
  });
  await client.ensureActiveEpoch();
  h.setToken({ state: "named", principal: "B" }, "tokenChanged", "own");
  await until(() => client.snapshot().kind === "memoryOnly");
  expect(h.owned()).toEqual({ principal: "B", accountEpoch: 2 });
  expect(client.snapshot()).toMatchObject({
    attachedAccount: { principal: "B", accountEpoch: 2 },
    clearPending: false,
  });
  expect(clears).toEqual([false]);
  h.epochChanged(epoch(1, 2, "B"));
  expect(client.snapshot().kind).toBe("memoryOnly");
  expect(clears).toEqual([false]);
});

test("a worker quota error during close leaves the drain closing", async () => {
  const gate = Promise.withResolvers<void>();
  const client = h.join("window", { flushBeforeDetach: () => gate.promise });
  const active = (await client.ensureActiveEpoch())!;
  await until(() => client.holdsLock());
  const closing = client.close();
  try {
    const id = epochId(active);
    h.workerEvents.get(id)!.receive({
      type: "quota-exceeded",
      epochId: id,
      workerId: `worker:${id}`,
    });
    expect(client.snapshot()).toMatchObject({
      kind: "draining",
      exit: "closed",
    });
    expect(h.channelMessages).not.toContainEqual(
      expect.objectContaining({ type: "opfsQuota" }),
    );
  } finally {
    gate.resolve();
    await closing;
  }
  expect(client.snapshot().kind).toBe("closed");
});

test("a reset held after its journal commit does not purge again on release", async () => {
  const commits: string[] = [];
  const client = h.join("window", {
    onPurgeCommitted: ({ kind }) => commits.push(kind),
  });
  const before = await client.ensureActiveEpoch();
  await until(() => client.holdsLock());
  h.hooks.beforeList = async () => {
    h.hooks.beforeList = undefined;
    h.setToken({ state: "unreadable", principal: "A" }, "tokenHeld");
  };
  await client.purge(reset);
  expect(client.snapshot()).toMatchObject({ kind: "tokenHold" });
  expect(h.published()).toEqual(before);
  expect(commits).toEqual(["reset"]);
  h.setToken({ state: "named", principal: "A" }, "tokenReleased");
  await until(() => client.holdsLock());
  expect(h.owned()?.accountEpoch).toBe(2);
  expect(commits).toEqual(["reset"]);
});

test("a reset aborted by the token fence retries if the token recovers before exit", async () => {
  const commits: string[] = [];
  const client = h.join("window", {
    onPurgeCommitted: ({ kind }) => commits.push(kind),
  });
  await client.ensureActiveEpoch();
  await until(() => client.holdsLock());
  h.hooks.beforeDecision = async () => {
    h.hooks.beforeDecision = undefined;
    h.setToken({ state: "unparsable", principal: "A" }, "tokenHeld");
  };
  h.hooks.decisionFailed = () => {
    h.hooks.decisionFailed = undefined;
    h.setToken({ state: "named", principal: "A" }, "tokenReleased");
  };
  await client.purge(reset);
  await until(() => client.holdsLock());
  expect(h.owned()?.accountEpoch).toBe(2);
  expect(commits).toEqual(["reset"]);
});

test("quota during owner recovery posts the failed source and preserves the owner", async () => {
  const source = epoch(4, 2);
  const stale = epoch(1);
  h.seed({ principal: "A", accountEpoch: 2 }, stale);
  h.orphan(source);
  h.hooks.beforeCopy = async () => {
    throw new DOMException("Disk full", "QuotaExceededError");
  };
  const client = h.join("window");
  await client.ensureActiveEpoch();
  expect(client.snapshot()).toMatchObject({
    kind: "memoryOnly",
    reason: "opfsQuota",
    attachedAccount: { principal: "A", accountEpoch: 2 },
  });
  expect(h.published()).toEqual(stale);
  expect(h.copies).toEqual(["v116-a2-g5"]);
  expect(h.channelMessages).toContainEqual({
    type: "opfsQuota",
    epochId: epochId(source),
    from: "window",
  });
});

test.each([
  { label: "no capture", rows: [] },
  { label: "captured rows", rows: capture },
])(
  "reset with OPFS missing abandons the file without publication ($label)",
  async ({ rows }) => {
    const client = h.join("window", {
      prepareReset: async () => ({
        capture: rows,
        convexCollections: [],
        protectedRows: [],
      }),
    });
    const before = await client.ensureActiveEpoch();
    await until(() => client.holdsLock());
    h.hooks.beforeCopy = async () => {
      throw new DOMException("OPFS access is blocked", "SecurityError");
    };
    await client.purge(reset);
    expect(h.owned()?.accountEpoch).toBe(2);
    expect(h.published()).toEqual(before);
    expect(h.copies).toEqual(["v116-a2-g1"]);
    expect(h.files.has("v116-a2-g1")).toBe(false);
    expect(client.snapshot()).toMatchObject({
      kind: "memoryOnly",
      reason: "opfs",
    });
  },
);

test("a stale publication recovers to an empty file when no candidate passes quick_check and user_version", async () => {
  const broken = epoch(5, 2);
  const wrongVersion = epoch(4, 2);
  h.seed({ principal: "A", accountEpoch: 2 }, epoch(1));
  h.orphan(broken);
  h.orphan(wrongVersion);
  const db = h.files.get(epochId(broken))!;
  openSchema(driverFor(db), false, broken.schemaVersion);
  db.exec(`
    CREATE TABLE damaged (value INTEGER CHECK (value > 0));
    PRAGMA ignore_check_constraints = ON;
    INSERT INTO damaged VALUES (-1);
    PRAGMA ignore_check_constraints = OFF;
  `);
  expect(db.query("PRAGMA quick_check").get()).toEqual({
    quick_check: "CHECK constraint failed in damaged",
  });
  const client = h.join("window");
  await client.ensureActiveEpoch();
  await until(() => client.holdsLock());
  expect(h.copies).toEqual(["v116-a2-g6", "v116-a2-g6"]);
  expect(h.published()).toMatchObject({
    accountEpoch: 2,
    generation: 6,
    copyLineage: 6,
  });
  expect(
    h.files.get("v116-a2-g6")!.query("SELECT id FROM collection_rows").all(),
  ).toEqual([]);
});

test("clearing localStorage leaves a memory-only window attached", async () => {
  const client = h.join("window", { directories: null });
  await client.ensureActiveEpoch();
  const before = client.snapshot();
  h.clearStorage();
  expect(client.snapshot()).toBe(before);
  expect(h.mutations).toHaveLength(1);
});

test("a panel without an owner retries discovery when any newer epoch is published", async () => {
  const panel = h.join("panel", { panel: true, workerTimeoutMs: 20 });
  await panel.ensureActiveEpoch();
  await until(() => panel.snapshot().kind === "memoryOnly");
  const successor = epoch(2);
  h.epochChanged(successor);
  expect(panel.snapshot().kind).toBe("ownerRead");
  const owner = h.join("owner");
  await owner.ensureActiveEpoch();
  await until(() => panel.snapshot().kind === "ready");
  expect(panel.activeEpoch()).toEqual(successor);
  expect(panel.holdsLock()).toBe(false);
});

test.each(["SQLITE_CORRUPT", "SQLITE_NOTADB"])(
  "a raw %s copy error immediately chooses the host fallback",
  async (code) => {
    const client = h.join("window", { canPrepareEmpty: () => true });
    const source = (await client.ensureActiveEpoch())!;
    await until(() => client.holdsLock());
    h.hooks.beforeCopy = async () => {
      throw new Error(code);
    };
    client.handleEpochFailure(source);
    await until(
      () => client.holdsLock() || client.snapshot().kind === "memoryOnly",
    );
    expect(h.published()).toMatchObject({ generation: 2, copyLineage: 2 });
    expect(h.copies).toEqual(["v116-a1-g2"]);
  },
);

test.each(["worker-closing", "worker-epoch-failed"] as const)(
  "a prepared worker is no longer alive after %s while the caller verifies ownership",
  async (type) => {
    const target = epoch(1);
    const id = epochId(target);
    let receive!: (data: unknown) => void;
    let terminations = 0;
    const commands: unknown[] = [];
    const session = await openWorkerSession(
      (_epoch, callback) => {
        receive = callback;
        return {
          postMessage(command) {
            commands.push(command);
            queueMicrotask(() =>
              receive({
                type: "worker-ready",
                epochId: id,
                workerId: "test-worker",
                epoch: target,
              }),
            );
          },
          terminate() {
            terminations++;
          },
        };
      },
      { type: "init", epoch: target, unpublished: true },
      new AbortController().signal,
      () => {},
      () => {},
    );
    expect(session.alive()).toBe(true);
    receive({ type, epochId: id, workerId: "test-worker" });
    expect(session.alive()).toBe(false);
    session.publish();
    expect(terminations).toBe(1);
    expect(commands).toHaveLength(1);
  },
);

test("a stalled durable token lookup with a named tracker reports idbBlocked", async () => {
  h.hooks.resolve = () => new Promise(() => {});
  const client = h.join("window", { ownerTimeoutMs: 20 });
  await client.ensureActiveEpoch();
  expect(client.snapshot()).toMatchObject({
    kind: "memoryOnly",
    reason: "idbBlocked",
  });
  expect(h.owned()).toBeNull();
});

const confirmExits = [
  "readError",
  "readTimeout",
  "lockTimeout",
  "unreadable",
  "unparsable",
  "absent",
  "durableToken",
] as const;

test.each(
  confirmExits.flatMap((fault) => [
    { role: "owner", fault },
    { role: "peer", fault },
  ]),
)(
  "M11 refuses the $role client on $fault before it can serve",
  async ({ role, fault }) => {
    const source = epoch();
    const states: string[] = [];
    const trackedOwner = { principal: "A", accountEpoch: 1 };
    const unlock = Promise.withResolvers<void>();
    const durable = Promise.withResolvers<string>();
    let blocking: Promise<void> | undefined;
    h.seed(trackedOwner, source);
    if (role === "peer") {
      const owner = h.join("existing-owner");
      await owner.ensureActiveEpoch();
      await until(() => owner.holdsLock());
    }
    const client = h.join("confirming", {
      panel: role === "peer",
      ownerTimeoutMs: 35,
      workerTimeoutMs: 500,
      onStateChange(state) {
        states.push(state.kind);
        if (state.kind === "workerOpening" && fault === "lockTimeout") {
          blocking = h.locks.request(
            CACHE_OWNER_LOCK,
            new AbortController().signal,
            () => unlock.promise,
          );
        }
      },
    });
    if (fault !== "lockTimeout") {
      h.hooks.readOwner = async () => {
        h.hooks.readOwner = undefined;
        if (fault === "readError") throw new Error("Owner journal unavailable");
        if (fault === "readTimeout") await new Promise(() => {});
        if (fault === "unreadable" || fault === "unparsable")
          h.setToken({ state: fault, principal: "A" });
        if (fault === "absent" || fault === "durableToken") {
          h.setToken({ state: "absent", principal: null });
          if (fault === "durableToken") {
            h.hooks.snapshot = () => "A";
            h.hooks.resolve = () => durable.promise;
          }
        }
      };
    }
    try {
      expect(await client.ensureActiveEpoch()).toEqual(source);
      if (fault === "durableToken") {
        await until(() => client.snapshot().kind === "ownerRead");
        expect(states).toEqual(["ownerRead", "workerOpening", "ownerRead"]);
      } else if (fault === "absent") {
        await until(() => client.snapshot().kind === "signedOut");
      } else if (fault === "unreadable" || fault === "unparsable") {
        await until(() => client.snapshot().kind === "tokenHold");
      } else {
        const reason = {
          readError: "idbUnavailable",
          readTimeout: "idbBlocked",
          lockTimeout: "ownerBusy",
        }[fault];
        await until(() => client.snapshot().kind === "memoryOnly");
        expect(client.snapshot()).toMatchObject({ reason });
      }
      expect(states).not.toContain("ready");
      expect(h.channelMessages).not.toContainEqual(
        expect.objectContaining({ type: "ownerReady", from: "confirming" }),
      );
      expect(client.activeEpoch()).toBeNull();
      if (role === "owner") {
        expect(h.eventLog).toContain("terminate v116-a1-g1");
        expect(h.held.has(epochLockName(source))).toBe(false);
      }
      expect(h.published()).toEqual(source);
    } finally {
      unlock.resolve();
      await blocking;
      client.close();
      durable.resolve("A");
    }
  },
);

test.each(["held", "switched"] as const)(
  "copyOk cannot publish for the source owner after the token is %s",
  async (change) => {
    const client = h.join("window");
    const source = (await client.ensureActiveEpoch())!;
    await until(() => client.holdsLock());
    h.hooks.beforeCopy = async () => {
      h.hooks.readOwner = async () => {
        h.hooks.readOwner = undefined;
        if (change === "held")
          h.setToken({ state: "unreadable", principal: "A" });
        else h.setToken({ state: "named", principal: "B" });
      };
    };
    client.handleEpochFailure(source);
    if (change === "held") {
      await until(() => client.snapshot().kind === "tokenHold");
      expect(h.published()).toEqual(source);
    } else {
      await until(
        () => client.holdsLock() && client.activeEpoch()?.principal === "B",
      );
      expect(h.published()).toMatchObject({ principal: "B", accountEpoch: 2 });
    }
    expect(h.copies).toEqual(["v116-a1-g2"]);
    expect(h.eventLog).toContain("remove v116-a1-g2");
    expect(h.eventLog).not.toContain("publish v116-a1-g2");
  },
);

test("a follower reports refill when the host replaces an unreadable file with new lineage", async () => {
  const host = h.join("host", { canPrepareEmpty: () => true });
  const source = (await host.ensureActiveEpoch())!;
  await until(() => host.holdsLock());
  const attachments: unknown[] = [];
  const follower = h.join("follower", {
    onAttachment: (change, file) => attachments.push({ change, file }),
  });
  await follower.ensureActiveEpoch();
  await until(() => follower.snapshot().kind === "ready");
  h.hooks.beforeCopy = async () => {
    throw new Error("SQLITE_CORRUPT");
  };
  host.handleEpochFailure(source);
  await until(
    () =>
      follower.snapshot().kind === "ready" &&
      follower.activeEpoch()?.generation === 2,
  );
  expect(attachments).toEqual([
    { change: "initial", file: source },
    {
      change: "refill",
      file: expect.objectContaining({
        accountEpoch: source.accountEpoch,
        generation: 2,
        copyLineage: 2,
      }),
    },
  ]);
});

test.each([
  { kind: "reset", fault: "listing" },
  { kind: "reset", fault: "quota" },
  { kind: "reset", fault: "missing OPFS" },
  { kind: "signOut", fault: "listing" },
] as const)(
  "post-commit $kind resolves the new principal after $fault fails",
  async ({ kind, fault }) => {
    const clears: boolean[] = [];
    const states: string[] = [];
    const commits: string[] = [];
    const client = h.join("window", {
      onAccountClear: (keep) => clears.push(keep),
      onStateChange: ({ kind }) => states.push(kind),
      onPurgeCommitted: ({ kind }) => commits.push(kind),
      ...(fault !== "listing"
        ? {
            prepareReset: async () => ({
              capture,
              convexCollections: [],
              protectedRows: [],
            }),
          }
        : {}),
    });
    await client.ensureActiveEpoch();
    await until(() => client.holdsLock());
    if (kind === "signOut") h.setToken({ state: "absent", principal: null });
    const committed = {
      principal: kind === "reset" ? "A" : null,
      accountEpoch: 2,
    };
    const changePrincipal = () => {
      expect(h.owned()).toEqual(committed);
      expect(client.snapshot()).toMatchObject({
        kind: "purging",
        phase: "locked",
      });
      h.setToken(
        { state: "named", principal: "B" },
        "tokenChanged",
        kind === "reset" ? "sibling" : "own",
      );
    };
    if (fault === "listing") {
      h.hooks.beforeList = async () => {
        h.hooks.beforeList = undefined;
        changePrincipal();
        throw new Error("Directory listing failed");
      };
    } else {
      h.hooks.beforeCopy = async () => {
        changePrincipal();
        throw new DOMException(
          "Preparing the copy failed",
          fault === "quota" ? "QuotaExceededError" : "SecurityError",
        );
      };
    }
    states.length = 0;
    await client.purge({ kind, principal: committed.principal });
    expect(states).toContain("ownerRead");
    expect(states).not.toContain("memoryOnly");
    await until(() => client.holdsLock());
    expect(commits).toEqual([kind]);
    expect(h.owned()).toEqual({ principal: "B", accountEpoch: 3 });
    expect(client.snapshot()).toMatchObject({
      attachedAccount: { principal: "B", accountEpoch: 3 },
      clearPending: false,
    });
    expect(clears).toEqual([kind === "reset", false]);
    h.epochChanged(client.activeEpoch()!);
    expect(clears).toEqual([kind === "reset", false]);
  },
);

test.each(["resume", "storage"] as const)(
  "a newer-schema reset clears an older tab's memory once on %s",
  async (notice) => {
    const initial = { ...epoch(), schemaVersion: 117 };
    h.seed({ principal: "A", accountEpoch: 1 }, initial);
    const clears: boolean[] = [];
    const client = h.join("window", {
      onAccountClear: (keep) => clears.push(keep),
    });
    await client.ensureActiveEpoch();
    expect(client.snapshot()).toMatchObject({
      kind: "memoryOnly",
      reason: "schemaNewer",
      attachedAccount: initial,
    });
    const reset = { ...initial, accountEpoch: 2 };
    h.seed({ principal: "A", accountEpoch: 2 }, reset);
    if (notice === "storage") h.epochChanged(reset);
    else client.resume();
    expect(client.snapshot().kind).toBe("ownerRead");
    await until(() => client.snapshot().kind === "memoryOnly");
    expect(client.snapshot()).toMatchObject({
      reason: "schemaNewer",
      attachedAccount: reset,
    });
    expect(h.published()).toEqual(reset);
    expect(h.files.size).toBe(0);
    client.resume();
    expect(clears).toEqual([true]);
  },
);

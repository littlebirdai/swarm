import { expect, test } from "bun:test";
import { CACHE_OWNER_LOCK } from "./cache-locks";
import { epoch, ownershipHarness, until } from "./__tests__/ownership-harness";
import { UnreadableCopy } from "./opfs-copy";
import { epochLockName, type ResetPreparation } from "./protocol";

const reset = { kind: "reset", principal: "A" } as const;
const capture: ResetPreparation = {
  convexCollections: ["sessions"],
  protectedRows: [],
  capture: [
    {
      collection: "sessions",
      id: "draft",
      timestamp: null,
      value: '{"_id":"draft"}',
    },
  ],
};

test("release to an absent token clears account memory and retains the attachment", async () => {
  const h = ownershipHarness();
  const cleared: boolean[] = [];
  const client = h.join("window", {
    onAccountClear: (keep) => cleared.push(keep),
  });
  try {
    const attached = await client.ensureActiveEpoch();
    await until(() => client.holdsLock());
    h.setToken({ principal: "A", state: "unreadable" }, "tokenHeld");
    h.setToken({ principal: null, state: "absent" }, "tokenReleased");
    await until(() => client.snapshot().kind === "signedOut");
    expect(cleared).toEqual([false]);
    expect(client.snapshot().attachedAccount).toEqual(attached);
    expect(h.mutations).toHaveLength(1);
  } finally {
    h.close();
  }
});

test.each(["A", null])(
  "release with tracker %s checks for a durable token before signing out",
  async (tracked) => {
    const h = ownershipHarness();
    const cleared: boolean[] = [];
    const client = h.join("window", {
      onAccountClear: (keep) => cleared.push(keep),
    });
    try {
      const attached = await client.ensureActiveEpoch();
      await until(() => client.holdsLock());
      h.setToken({ principal: "A", state: "unreadable" }, "tokenHeld");
      h.hooks.snapshot = () => tracked;
      const resolved = Promise.withResolvers<string>();
      h.hooks.resolve = () => resolved.promise;
      h.setToken({ principal: null, state: "absent" }, "tokenReleased");
      expect(client.snapshot().kind).toBe("ownerRead");
      expect(cleared).toEqual([]);
      h.setToken({ principal: "A", state: "named" }, "tokenChanged", "own");
      h.hooks.snapshot = () => "A";
      resolved.resolve("A");
      await until(() => client.holdsLock());
      expect(client.activeEpoch()).toEqual(attached);
    } finally {
      h.close();
    }
  },
);

test("a sibling token change clears memory once while held and release boots the new account", async () => {
  const h = ownershipHarness();
  const cleared: boolean[] = [];
  const client = h.join("window", {
    onAccountClear: (keep) => cleared.push(keep),
  });
  try {
    await client.ensureActiveEpoch();
    await until(() => client.holdsLock());
    h.setToken({ principal: "A", state: "unreadable" }, "tokenHeld");
    h.setToken({ principal: "B", state: "unreadable" }, "tokenChanged");
    expect(client.snapshot().kind).toBe("tokenHold");
    expect(cleared).toEqual([false]);
    expect(h.owned()?.principal).toBe("A");
    h.setToken({ principal: "B", state: "named" }, "tokenReleased");
    await until(() => client.holdsLock());
    expect(client.activeEpoch()?.principal).toBe("B");
    expect(cleared).toEqual([false]);
  } finally {
    h.close();
  }
});

test.each(["corrupt", "missing"] as const)(
  "a non-host waits in ownerRead for a published replacement when the source is %s",
  async (failure) => {
    const h = ownershipHarness();
    const client = h.join("window", { fallbackTimeoutMs: 1000 });
    try {
      const source = (await client.ensureActiveEpoch())!;
      await until(() => client.holdsLock());
      h.hooks.beforeCopy = async () => {
        throw failure === "corrupt"
          ? new UnreadableCopy("Corrupt source")
          : new Error("Missing required OPFS APIs");
      };
      client.handleEpochFailure(source);
      await until(() => client.snapshot().kind === "ownerRead");
      expect(h.held.has(CACHE_OWNER_LOCK)).toBe(false);
      expect(h.held.has(epochLockName(source))).toBe(false);
      expect(h.published()).toEqual(source);
      h.epochChanged(epoch());
      expect(client.snapshot().kind).toBe("ownerRead");
      const successor = epoch(2);
      h.epochChanged(successor);
      await until(() => client.holdsLock());
      expect(client.activeEpoch()).toEqual(successor);
      expect(
        h.eventLog.filter((event) => event.startsWith("publish ")),
      ).toEqual(["publish v116-a1-g1"]);
    } finally {
      h.close();
    }
  },
);

test("a non-host fallback expires in memory without reopening or publishing the failed source", async () => {
  const h = ownershipHarness();
  const states: string[] = [];
  const client = h.join("window", {
    fallbackTimeoutMs: 20,
    onStateChange: ({ kind }) => states.push(kind),
  });
  try {
    const source = (await client.ensureActiveEpoch())!;
    await until(() => client.holdsLock());
    states.length = 0;
    h.hooks.beforeCopy = async () => {
      throw new UnreadableCopy("Corrupt source");
    };
    client.handleEpochFailure(source);
    await until(() => client.snapshot().kind === "memoryOnly");
    expect(states.slice(-2)).toEqual(["ownerRead", "memoryOnly"]);
    expect(client.snapshot()).toMatchObject({ reason: "opfs" });
    expect(h.published()).toEqual(source);
    expect(h.copies).toEqual(["v116-a1-g2"]);
  } finally {
    h.close();
  }
});

test.each(["opfs", "epochStore", "schemaNewer"] as const)(
  "reset from memoryOnly(%s) commits ownership without opening or publishing an OPFS file",
  async (reason) => {
    const h = ownershipHarness();
    const client = h.join("window", { prepareReset: async () => capture });
    try {
      if (reason === "opfs")
        h.hooks.beforeList = async () => {
          throw new Error("OPFS unavailable");
        };
      if (reason === "epochStore") h.hooks.failWrite = true;
      if (reason === "schemaNewer")
        h.seed(
          { principal: "A", accountEpoch: 1 },
          { ...epoch(), schemaVersion: 117 },
        );
      await client.ensureActiveEpoch();
      expect(client.snapshot()).toMatchObject({ kind: "memoryOnly", reason });
      const initial = h.published();
      const owner = h.owned()!;
      h.hooks.failWrite = false;
      h.hooks.beforeList = undefined;
      h.seed(owner, reason === "schemaNewer" ? null : initial);
      const before = h.published();
      await client.purge(reset);
      expect(h.owned()).toEqual({
        principal: "A",
        accountEpoch: owner.accountEpoch + 1,
      });
      expect(client.snapshot()).toMatchObject({ kind: "memoryOnly", reason });
      expect(h.published()).toEqual(before);
      expect(h.files.size).toBe(0);
    } finally {
      h.close();
    }
  },
);

test.each([1, 3] as const)(
  "purge and its owner read share a three-attempt publish budget (%s stale reads)",
  async (staleReads) => {
    const h = ownershipHarness();
    const client = h.join("window");
    try {
      const source = (await client.ensureActiveEpoch())!;
      await until(() => client.holdsLock());
      let listings = 0;
      let lastSibling = source;
      h.hooks.beforeList = async () => {
        if (++listings > staleReads) return;
        lastSibling = epoch(1, h.owned()!.accountEpoch + 1, "B");
        h.epochChanged(lastSibling);
      };
      await client.purge(reset);
      await until(() =>
        staleReads === 3
          ? client.snapshot().kind === "memoryOnly"
          : client.holdsLock(),
      );
      if (staleReads === 3) {
        expect(listings).toBe(3);
        expect(client.snapshot()).toMatchObject({ reason: "epochStore" });
        expect(h.published()).toEqual(lastSibling);
      } else {
        expect(listings).toBe(2);
        expect(h.published()?.principal).toBe("A");
        expect(h.published()?.accountEpoch).toBeGreaterThan(
          lastSibling.accountEpoch,
        );
      }
    } finally {
      h.close();
    }
  },
);

function holdLock(h: ReturnType<typeof ownershipHarness>, name: string) {
  const held = Promise.withResolvers<void>();
  const granted = Promise.withResolvers<void>();
  const done = h.locks.request(name, new AbortController().signal, () => {
    granted.resolve();
    return held.promise;
  });
  return { granted: granted.promise, release: held.resolve, done };
}

test.each([
  "ownerLock",
  "sourceLock",
  "publish",
  "ownerRead",
  "ownerReadTimeout",
  "copyLimit",
] as const)(
  "rotation preserves the published file on %s failure",
  async (fault) => {
    const h = ownershipHarness();
    const client = h.join("window", {
      ownerTimeoutMs: 20,
      quiesceTimeoutMs: 20,
      canPrepareEmpty: () => true,
    });
    let blocker: ReturnType<typeof holdLock> | undefined;
    try {
      const source = (await client.ensureActiveEpoch())!;
      await until(() => client.holdsLock());
      if (fault === "ownerLock" || fault === "sourceLock") {
        blocker = holdLock(
          h,
          fault === "ownerLock" ? CACHE_OWNER_LOCK : epochLockName(source),
        );
        if (fault === "ownerLock") await blocker.granted;
      } else if (fault === "publish") h.hooks.failWrite = true;
      else if (fault === "copyLimit")
        h.hooks.beforeCopy = async () => {
          throw new Error("Transient write failure");
        };
      else
        h.hooks.beforeCopy = async () => {
          h.hooks.readOwner =
            fault === "ownerRead"
              ? async () => {
                  throw new Error("Journal read failed");
                }
              : () => new Promise(() => {});
        };
      client.handleEpochFailure(source);
      await until(() => client.snapshot().kind === "memoryOnly");
      expect(client.snapshot()).toMatchObject({
        reason: {
          ownerLock: "ownerBusy",
          sourceLock: "ownerBusy",
          publish: "epochStore",
          ownerRead: "idbUnavailable",
          ownerReadTimeout: "idbBlocked",
          copyLimit: "rotationLimit",
        }[fault],
      });
      expect(h.published()).toEqual(source);
      expect([...h.files.keys()]).toEqual(["v116-a1-g1"]);
      expect(h.copies.length).toBe(
        fault === "copyLimit" ? 2 : fault.endsWith("Lock") ? 0 : 1,
      );
    } finally {
      blocker?.release();
      await blocker?.done;
      h.close();
    }
  },
);

test.each(["generation", "schema"] as const)(
  "a rotation abandons its prepared copy when the publish fence finds a newer %s",
  async (kind) => {
    const h = ownershipHarness();
    const client = h.join("window");
    try {
      const source = (await client.ensureActiveEpoch())!;
      await until(() => client.holdsLock());
      const successor =
        kind === "schema" ? { ...source, schemaVersion: 117 } : epoch(3);
      h.hooks.beforeCopy = async () => {
        h.seed(h.owned(), successor);
      };
      client.handleEpochFailure(source);
      await until(() =>
        kind === "schema"
          ? client.snapshot().kind === "memoryOnly"
          : client.activeEpoch()?.generation === 3,
      );
      if (kind === "schema")
        expect(client.snapshot()).toMatchObject({ reason: "schemaNewer" });
      expect(h.published()).toEqual(successor);
      expect(h.files.has("v116-a1-g2")).toBe(false);
    } finally {
      h.close();
    }
  },
);

test.each(["lock", "transaction"] as const)(
  "a held token at the purge %s defers the reset until release",
  async (point) => {
    const h = ownershipHarness();
    const committed: string[] = [];
    const client = h.join("window", {
      onPurgeCommitted: (request) => committed.push(request.kind),
    });
    let blocker: ReturnType<typeof holdLock> | undefined;
    try {
      await client.ensureActiveEpoch();
      await until(() => client.holdsLock());
      if (point === "lock") {
        blocker = holdLock(h, CACHE_OWNER_LOCK);
        await blocker.granted;
      } else {
        h.hooks.beforeDecision = async () => {
          h.hooks.beforeDecision = undefined;
          h.setToken({ principal: "A", state: "unparsable" }, "tokenHeld");
        };
      }
      const purging = client.purge(reset);
      expect(client.snapshot().kind).toBe("purging");
      if (blocker) {
        h.setToken({ principal: "A", state: "unreadable" }, "tokenHeld");
        blocker.release();
      }
      await purging;
      expect(client.snapshot().kind).toBe("tokenHold");
      expect(committed).toEqual([]);
      expect(h.owned()?.accountEpoch).toBe(1);
      h.setToken({ principal: "A", state: "named" }, "tokenReleased");
      await until(() => client.holdsLock());
      expect(h.owned()?.accountEpoch).toBe(2);
      expect(committed).toEqual(["reset"]);
    } finally {
      blocker?.release();
      h.close();
    }
  },
);

test("a reset queued for an earlier account is dropped at lock grant", async () => {
  const h = ownershipHarness();
  const committed: string[] = [];
  const client = h.join("window", {
    onPurgeCommitted: (request) => committed.push(request.kind),
  });
  await client.ensureActiveEpoch();
  await until(() => client.holdsLock());
  const blocker = holdLock(h, CACHE_OWNER_LOCK);
  try {
    await blocker.granted;
    const purging = client.purge(reset);
    h.setToken({ principal: "B", state: "named" }, "tokenChanged");
    blocker.release();
    await purging;
    await until(() => client.holdsLock());
    expect(committed).toEqual([]);
    expect(h.owned()).toEqual({ principal: "B", accountEpoch: 2 });
    expect(h.copies).toEqual([]);
  } finally {
    blocker.release();
    h.close();
  }
});

test.each(["list", "schema", "sourceLock", "quota", "ownerLock"] as const)(
  "reset respects the ownership and publication fence on %s failure",
  async (fault) => {
    const h = ownershipHarness();
    const client = h.join("window", {
      prepareReset: async () => capture,
      ownerTimeoutMs: 20,
      quiesceTimeoutMs: 20,
    });
    let blocker: ReturnType<typeof holdLock> | undefined;
    try {
      const source = (await client.ensureActiveEpoch())!;
      await until(() => client.holdsLock());
      let expected = source;
      if (fault === "ownerLock" || fault === "sourceLock") {
        blocker = holdLock(
          h,
          fault === "ownerLock" ? CACHE_OWNER_LOCK : epochLockName(source),
        );
        if (fault === "ownerLock") await blocker.granted;
      } else if (fault === "list") {
        h.hooks.beforeList = async () => {
          throw new Error("OPFS listing failed");
        };
      } else if (fault === "schema") {
        expected = { ...source, schemaVersion: 117 };
        h.hooks.beforeCopy = async () => {
          h.seed(h.owned(), expected);
        };
      } else {
        h.hooks.beforeCopy = async () => {
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        };
      }
      await client.purge(reset);
      expect(client.snapshot()).toMatchObject({
        kind: "memoryOnly",
        reason: {
          list: "opfs",
          schema: "schemaNewer",
          sourceLock: "ownerBusy",
          quota: "opfsQuota",
          ownerLock: "ownerBusy",
        }[fault],
      });
      expect(h.published()).toEqual(expected);
      expect(h.owned()?.accountEpoch).toBe(fault === "ownerLock" ? 1 : 2);
      expect([...h.files.keys()]).toEqual(["v116-a1-g1"]);
    } finally {
      blocker?.release();
      await blocker?.done;
      h.close();
    }
  },
);

test("a memory-only window resumes after a missed account publication and clears the old account", async () => {
  const h = ownershipHarness();
  const cleared: boolean[] = [];
  const client = h.join("window", {
    onAccountClear: (keep) => cleared.push(keep),
  });
  try {
    h.hooks.failWrite = true;
    await client.ensureActiveEpoch();
    expect(client.snapshot()).toMatchObject({
      kind: "memoryOnly",
      reason: "epochStore",
    });
    h.hooks.failWrite = false;
    const successor = epoch(1, 2);
    h.seed({ principal: "A", accountEpoch: 2 }, successor);
    client.resume();
    await until(() => client.holdsLock());
    expect(client.activeEpoch()).toEqual(successor);
    expect(cleared).toEqual([true]);
  } finally {
    h.close();
  }
});

test("a memory-only own switch and sign-out commit in order without restoring the old account", async () => {
  const h = ownershipHarness();
  const cleared: boolean[] = [];
  const committed: string[] = [];
  const client = h.join("window", {
    directories: null,
    onAccountClear: (keep) => cleared.push(keep),
    onPurgeCommitted: ({ kind }) => committed.push(kind),
  });
  try {
    await client.ensureActiveEpoch();
    expect(client.snapshot()).toMatchObject({
      kind: "memoryOnly",
      reason: "opfs",
    });
    h.setToken({ principal: "B", state: "named" }, "tokenChanged", "own");
    await until(
      () => client.snapshot().kind === "memoryOnly" && committed.length === 1,
    );
    expect(h.owned()).toEqual({ principal: "B", accountEpoch: 2 });
    h.setToken({ principal: null, state: "absent" }, "tokenChanged", "own");
    await until(() => client.snapshot().kind === "signedOut");
    expect(h.owned()).toEqual({ principal: null, accountEpoch: 3 });
    expect(committed).toEqual(["switch", "signOut"]);
    expect(cleared).toEqual([false, false]);
    expect(h.published()).toBeNull();
  } finally {
    h.close();
  }
});

test("a sibling account change leaves memory-only mode and clears the previous account", async () => {
  const h = ownershipHarness();
  const cleared: boolean[] = [];
  const client = h.join("window", {
    directories: null,
    onAccountClear: (keep) => cleared.push(keep),
  });
  try {
    await client.ensureActiveEpoch();
    expect(client.snapshot().kind).toBe("memoryOnly");
    h.setToken({ principal: "A", state: "unreadable" }, "tokenHeld");
    expect(client.snapshot().kind).toBe("tokenHold");
    expect(cleared).toEqual([]);
    h.setToken({ principal: "A", state: "named" }, "tokenReleased");
    await until(() => client.snapshot().kind === "memoryOnly");
    h.setToken({ principal: "B", state: "named" }, "tokenChanged");
    await until(() => client.snapshot().kind === "memoryOnly");
    expect(client.snapshot().attachedAccount?.principal).toBe("B");
    expect(cleared).toEqual([false]);
    expect(h.published()).toBeNull();
  } finally {
    h.close();
  }
});

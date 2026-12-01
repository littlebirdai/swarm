import { describe, expect, test } from "bun:test";
import { createAuthPrincipalTracker, type AuthPrincipalChange, type StorageEventLike } from "./authPrincipal";
import type { AuthStorageWriteListener } from "./durableAuthStorage";

const JWT_KEY = "__convexAuthJWT_test";

function b64url(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
/** An unsigned token shaped like Convex Auth's: `sub` is `<user>|<session>`. */
export function fakeToken(principalId: string, sessionId = "s1"): string {
  return `${b64url({ alg: "RS256", typ: "JWT" })}.${b64url({ sub: `${principalId}|${sessionId}`, iss: "https://x.convex.site", aud: "convex" })}.sig`;
}

function harness(initial?: string) {
  const local = new Map<string, string>();
  if (initial) local.set(JWT_KEY, initial);
  const storageListeners = new Set<(e: StorageEventLike) => void>();
  const writeListeners = new Set<AuthStorageWriteListener>();
  let durable: string | null = initial ?? null;
  const nativeArea = { native: true };
  const tracker = createAuthPrincipalTracker({
    jwtKey: JWT_KEY,
    subscribeWrites: (l) => { writeListeners.add(l); return () => writeListeners.delete(l); },
    readDurable: async (key) => (key === JWT_KEY ? durable : null),
    localStorage: { getItem: (k) => local.get(k) ?? null },
    eventTarget: {
      addEventListener: (_t, l) => { storageListeners.add(l); },
      removeEventListener: (_t, l) => { storageListeners.delete(l); },
    },
    nativeStorageArea: nativeArea,
  });
  const changes: AuthPrincipalChange[] = [];
  tracker.subscribe((c) => changes.push(c));
  return {
    tracker, changes, local,
    setDurable: (v: string | null) => { durable = v; },
    /** A sibling window wrote the key: native storage event, native area. */
    siblingWrite: (key: string | null, value: string | null, area: unknown = nativeArea) => {
      if (key === null) local.clear(); else if (value === null) local.delete(key); else local.set(key, value);
      for (const l of storageListeners) l({ key, storageArea: area });
    },
    /** This window wrote through the durable wrapper (no storage event here). */
    ownWrite: (key: string | null, value: string | null) => {
      if (key === null) local.clear(); else if (value === null) local.delete(key); else local.set(key, value);
      for (const l of writeListeners) l(key, value);
    },
  };
}

describe("auth principal tracker", () => {
  test("starts from the stored token", () => {
    const h = harness(fakeToken("userA"));
    expect(h.tracker.current()).toBe("userA");
    expect(h.tracker.epoch()).toBe(0);
    expect(h.changes).toEqual([]);
  });

  test("a sibling's logout is a change; a sibling's login as another user is another", () => {
    const h = harness(fakeToken("userA"));
    h.siblingWrite(JWT_KEY, null);
    expect(h.tracker.current()).toBeNull();
    expect(h.changes).toEqual([{ epoch: 1, previous: "userA", next: null, source: "sibling" }]);
    h.siblingWrite(JWT_KEY, fakeToken("userB"));
    expect(h.tracker.current()).toBe("userB");
    expect(h.changes[1]).toEqual({ epoch: 2, previous: null, next: "userB", source: "sibling" });
  });

  test("this window's own writes through the wrapper count too", () => {
    const h = harness(fakeToken("userA"));
    h.ownWrite(JWT_KEY, null);
    expect(h.changes).toEqual([{ epoch: 1, previous: "userA", next: null, source: "own" }]);
    h.ownWrite(null, null); // clear() with nothing stored: still nothing
    expect(h.changes.length).toBe(1);
  });

  test("same-user token rotation is silent, for sibling and own writes", () => {
    const h = harness(fakeToken("userA", "s1"));
    h.siblingWrite(JWT_KEY, fakeToken("userA", "s2"));
    h.ownWrite(JWT_KEY, fakeToken("userA", "s3"));
    expect(h.changes).toEqual([]);
    expect(h.tracker.epoch()).toBe(0);
    expect(h.tracker.current()).toBe("userA");
  });

  test("ignores other keys and other storage areas", () => {
    const h = harness(fakeToken("userA"));
    h.siblingWrite("unrelated", "x");
    h.siblingWrite(JWT_KEY, null, { session: true });
    // The area check is the library's own rule; a foreign area is not our storage.
    expect(h.changes).toEqual([]);
  });

  test("a storage clear confirms durable sign-out", async () => {
    const h = harness(fakeToken("userA"));
    h.setDurable(null);
    h.siblingWrite(null, null);
    await h.tracker.resolve();
    expect(h.changes).toEqual([{ epoch: 1, previous: "userA", next: null, source: "sibling" }]);
  });

  test("resolve reports a durable-only token once", async () => {
    const h = harness();
    h.setDurable(fakeToken("userA"));
    expect(h.tracker.current()).toBeNull();
    expect(await h.tracker.resolve()).toBe("userA");
    expect(h.tracker.current()).toBe("userA");
    expect(h.changes).toEqual([{ epoch: 1, previous: null, next: "userA", source: "sibling" }]);
    // The wrapper restores localStorage from IndexedDB on its next read.
    h.ownWrite(JWT_KEY, fakeToken("userA"));
    expect(h.changes).toEqual([{ epoch: 1, previous: null, next: "userA", source: "sibling" }]);
    expect(h.tracker.current()).toBe("userA");
  });

  test("resolve prefers localStorage and never adopts over a bound principal", async () => {
    const h = harness(fakeToken("userA"));
    h.setDurable(fakeToken("userB"));
    expect(await h.tracker.resolve()).toBe("userA");
    expect(h.changes).toEqual([]);
  });

  test("a token that is not a Convex Auth JWT names nobody", () => {
    const h = harness("garbage");
    expect(h.tracker.current()).toBeNull();
    h.siblingWrite(JWT_KEY, fakeToken("userA"));
    expect(h.changes).toEqual([{ epoch: 1, previous: null, next: "userA", source: "sibling" }]);
  });

  test("check reports a durable sign-out that events missed", async () => {
    const h = harness(fakeToken("userA"));
    h.local.delete(JWT_KEY);
    expect(h.changes).toEqual([]);
    h.setDurable(null);
    h.tracker.check();
    await h.tracker.resolve();
    expect(h.changes).toEqual([{ epoch: 1, previous: "userA", next: null, source: "sibling" }]);
    h.tracker.dispose();
    h.siblingWrite(JWT_KEY, fakeToken("userB"));
    expect(h.changes.length).toBe(1);
  });

  test("resolves global localStorage dynamically when localStorage option is omitted", () => {
    const hadDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const storageListeners = new Set<(e: StorageEventLike) => void>();
    const map = new Map<string, string>();
    const changes: AuthPrincipalChange[] = [];
    const target = {
      addEventListener: (_t: "storage", l: (e: StorageEventLike) => void) => {
        storageListeners.add(l);
      },
      removeEventListener: (_t: "storage", l: (e: StorageEventLike) => void) => {
        storageListeners.delete(l);
      },
    };
    let tracker: ReturnType<typeof createAuthPrincipalTracker> | undefined;
    try {
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        writable: true,
        value: undefined,
      });
      tracker = createAuthPrincipalTracker({
        jwtKey: JWT_KEY,
        subscribeWrites: () => () => {},
        readDurable: async () => null,
        eventTarget: target,
      });
      tracker.subscribe((c) => changes.push(c));
      expect(tracker.current()).toBeNull();

      const dynamicStorage = { getItem: (k: string) => map.get(k) ?? null };
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        writable: true,
        value: dynamicStorage,
      });
      map.set(JWT_KEY, fakeToken("userA"));
      tracker.check();
      expect(tracker.current()).toBe("userA");
      expect(changes).toEqual([{ epoch: 1, previous: null, next: "userA", source: "sibling" }]);

      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        get() {
          throw new Error("storage blocked");
        },
      });
      expect(() => {
        for (const l of storageListeners) l({ key: JWT_KEY, storageArea: dynamicStorage });
      }).not.toThrow();
      expect(tracker.current()).toBe("userA");
      expect(tracker.tokenState()).toBe("unreadable");
    } finally {
      tracker?.dispose();
      if (hadDescriptor) Object.defineProperty(globalThis, "localStorage", hadDescriptor);
      else delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  });

  test("rebinds global window storage listener when eventTarget option is omitted", () => {
    const hadWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const hadLocal = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const listenersA = new Set<(e: StorageEventLike) => void>();
    const listenersB = new Set<(e: StorageEventLike) => void>();
    const winA = {
      addEventListener: (_t: "storage", l: (e: StorageEventLike) => void) => {
        listenersA.add(l);
      },
      removeEventListener: (_t: "storage", l: (e: StorageEventLike) => void) => {
        listenersA.delete(l);
      },
    };
    const winB = {
      addEventListener: (_t: "storage", l: (e: StorageEventLike) => void) => {
        listenersB.add(l);
      },
      removeEventListener: (_t: "storage", l: (e: StorageEventLike) => void) => {
        listenersB.delete(l);
      },
    };
    const map = new Map<string, string>();
    const dynamicStorage = { getItem: (k: string) => map.get(k) ?? null };
    let tracker: ReturnType<typeof createAuthPrincipalTracker> | undefined;
    try {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        writable: true,
        value: winA,
      });
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        writable: true,
        value: dynamicStorage,
      });
      tracker = createAuthPrincipalTracker({
        jwtKey: JWT_KEY,
        subscribeWrites: () => () => {},
        readDurable: async () => null,
      });
      expect(listenersA.size).toBe(1);
      expect(listenersB.size).toBe(0);

      Object.defineProperty(globalThis, "window", {
        configurable: true,
        writable: true,
        value: winB,
      });
      tracker.check();
      expect(listenersA.size).toBe(0);
      expect(listenersB.size).toBe(1);

      map.set(JWT_KEY, fakeToken("userB"));
      for (const l of listenersB) l({ key: JWT_KEY, storageArea: dynamicStorage });
      expect(tracker.current()).toBe("userB");
    } finally {
      tracker?.dispose();
      if (hadWindow) Object.defineProperty(globalThis, "window", hadWindow);
      else delete (globalThis as { window?: unknown }).window;
      if (hadLocal) Object.defineProperty(globalThis, "localStorage", hadLocal);
      else delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  });
});

// A token that is present but does not parse is not a logout. The library
// still holds a token for someone; the tracker cannot say who, so it keeps
// the account it last knew, reports the state, and changes nothing. A purge
// on this path destroyed a signed-in user's cache, pending input and outbox.
describe("unparsable token", () => {
  test("after a valid principal, keeps the account and reports no change", () => {
    const h = harness(fakeToken("userA"));
    h.siblingWrite(JWT_KEY, "not.a.jwt");
    expect(h.changes).toEqual([]);
    expect(h.tracker.current()).toBe("userA");
    expect(h.tracker.tokenState()).toBe("unparsable");
    h.ownWrite(JWT_KEY, "header.payload");
    expect(h.changes).toEqual([]);
    expect(h.tracker.current()).toBe("userA");
  });

  test("a later valid token for another user is a change from the kept account", () => {
    const h = harness(fakeToken("userA"));
    h.siblingWrite(JWT_KEY, "garbage");
    h.siblingWrite(JWT_KEY, fakeToken("userB"));
    expect(h.changes).toEqual([{ epoch: 1, previous: "userA", next: "userB", source: "sibling" }]);
    expect(h.tracker.tokenState()).toBe("named");
  });

  test("a removal after an unparsable token is the logout", () => {
    const h = harness(fakeToken("userA"));
    h.siblingWrite(JWT_KEY, "garbage");
    h.siblingWrite(JWT_KEY, null);
    expect(h.changes).toEqual([{ epoch: 1, previous: "userA", next: null, source: "sibling" }]);
    expect(h.tracker.tokenState()).toBe("absent");
  });

  test("unparsable at boot names nobody and stays silent", async () => {
    const h = harness("garbage");
    expect(h.tracker.current()).toBeNull();
    expect(h.tracker.tokenState()).toBe("unparsable");
    expect(await h.tracker.resolve()).toBeNull();
    expect(h.changes).toEqual([]);
  });

  test("resolve keeps the account while the stored token is unparsable", async () => {
    const h = harness(fakeToken("userA"));
    h.siblingWrite(JWT_KEY, "garbage");
    expect(await h.tracker.resolve()).toBe("userA");
  });
});

// A durable read that throws (IndexedDB failing to open: quota, a blocked
// upgrade, private mode) says nothing about whether a token exists. That is
// not "absent": nothing may be purged on it.
describe("unreadable durable tier", () => {
  test("a rejected durable read is unreadable, not absent, and stays silent", async () => {
    const local = new Map<string, string>();
    const changes: AuthPrincipalChange[] = [];
    let fail = true;
    const tracker = createAuthPrincipalTracker({
      jwtKey: JWT_KEY,
      subscribeWrites: () => () => {},
      readDurable: async () => { if (fail) throw new Error("IndexedDB open failed"); return null; },
      localStorage: { getItem: (k) => local.get(k) ?? null },
      eventTarget: null,
    });
    tracker.subscribe((c) => changes.push(c));
    expect(tracker.tokenState()).toBe("absent");
    expect(await tracker.resolve()).toBeNull();
    expect(tracker.tokenState()).toBe("unreadable");
    expect(changes).toEqual([]);
    // Once the durable tier answers, the state is what it says.
    fail = false;
    expect(await tracker.resolve()).toBeNull();
    expect(tracker.tokenState()).toBe("absent");
  });

  test("a token in localStorage outranks an earlier unreadable durable tier", async () => {
    const local = new Map<string, string>();
    const tracker = createAuthPrincipalTracker({
      jwtKey: JWT_KEY,
      subscribeWrites: () => () => {},
      readDurable: async () => { throw new Error("IndexedDB open failed"); },
      localStorage: { getItem: (k) => local.get(k) ?? null },
      eventTarget: null,
    });
    await tracker.resolve();
    expect(tracker.tokenState()).toBe("unreadable");
    local.set(JWT_KEY, fakeToken("userA"));
    tracker.check();
    expect(tracker.tokenState()).toBe("named");
    expect(tracker.current()).toBe("userA");
  });
});

// The durable tier can hold a token that does not parse (an old format, a
// truncated write) while localStorage is empty. Like an unparsable local
// token, that is not "absent": nothing may be purged on it.
describe("unparsable durable token", () => {
  test("is reported as unparsable and stays silent", async () => {
    const local = new Map<string, string>();
    const changes: AuthPrincipalChange[] = [];
    let durable: string | null = "not.a.jwt";
    const tracker = createAuthPrincipalTracker({
      jwtKey: JWT_KEY,
      subscribeWrites: () => () => {},
      readDurable: async () => durable,
      localStorage: { getItem: (k) => local.get(k) ?? null },
      eventTarget: null,
    });
    tracker.subscribe((c) => changes.push(c));
    const warn = console.warn;
    console.warn = () => {};
    try {
      expect(await tracker.resolve()).toBeNull();
    } finally {
      console.warn = warn;
    }
    expect(tracker.tokenState()).toBe("unparsable");
    expect(changes).toEqual([]);
    // Once the durable tier holds nothing, the state is absent.
    durable = null;
    expect(await tracker.resolve()).toBeNull();
    expect(tracker.tokenState()).toBe("absent");
  });
});

test("an own sign-out is reported while storage reads throw, and cancels an old durable read", async () => {
  let local: string | null = fakeToken("userA");
  let unreadable = false;
  const durable = Promise.withResolvers<string | null>();
  const writes = new Set<AuthStorageWriteListener>();
  const tracker = createAuthPrincipalTracker({
    jwtKey: JWT_KEY,
    subscribeWrites: (listener) => { writes.add(listener); return () => writes.delete(listener); },
    readDurable: () => durable.promise,
    localStorage: { getItem() { if (unreadable) throw new Error("storage inaccessible"); return local; } },
  });
  const events: string[] = [];
  tracker.subscribe(({ next, source }) => events.push(`${source}:${next}`));
  tracker.subscribeTokenState(({ tokenState }) => events.push(tokenState));
  local = null;
  const resolve = tracker.resolve();
  unreadable = true;
  expect(tracker.current()).toBe("userA");
  for (const listener of writes) listener(JWT_KEY, null);
  expect(tracker.snapshot()).toBeNull();
  unreadable = false;
  durable.resolve(fakeToken("userA"));
  expect(await resolve).toBeNull();
  expect(tracker.tokenState()).toBe("absent");
  expect(events).toEqual(["unreadable", "own:null", "absent"]);
  tracker.dispose();
});

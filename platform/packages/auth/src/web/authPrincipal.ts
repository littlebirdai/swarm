// Which account this window acts for, read from the stored JWT.
//
// @convex-dev/auth keeps its token in React state and learns about sibling
// windows only through a storage listener that compares `event.storageArea`
// to the storage object it was given. An app that hands it a wrapper (the
// durable storage here) never passes that comparison, so a window whose
// sibling signed out or switched accounts keeps rendering and dispatching for
// the old account. This tracker is the supported replacement: it watches the
// JWT key through native storage events (siblings) and the wrapper's own
// writes (this window), parses the principal out of the token, and reports a
// change only when the PRINCIPAL changes. A token rotated for the same user
// is silent, so routine refresh never disturbs the app.
import { useSyncExternalStore } from "react";
import { parseAccessIdentity } from "../accessIdentity";
import type { AuthStorageWriteListener } from "./durableAuthStorage";

type AuthChangeSource = "own" | "sibling";
export type AuthPrincipalChange = { epoch: number; previous: string | null; next: string | null; source: AuthChangeSource };
export type AuthTokenStateChange = { tokenState: AuthTokenState; source: AuthChangeSource };

/**
 * absent: no token in either tier. named: the token names a principal.
 * unparsable: a token is stored but does not parse (a format the parser does
 * not know, a truncated write). unreadable: localStorage has no token and the
 * durable tier could not be read (IndexedDB failing to open: quota, a blocked
 * upgrade, private mode), so whether a token exists is unknown. Neither
 * unparsable nor unreadable is a logout: the tracker keeps the account it
 * last knew and reports no change. Only an absent token or a token naming
 * another principal moves the epoch.
 */
export type AuthTokenState = "absent" | "named" | "unparsable" | "unreadable";

export type AuthPrincipalTracker = {
  current: () => string | null;
  snapshot: () => string | null;
  tokenState: () => AuthTokenState;
  epoch: () => number;
  resolve: () => Promise<string | null>;
  /** Re-read storage and report a change if one was missed. */
  check: () => void;
  subscribe: (listener: (change: AuthPrincipalChange) => void) => () => void;
  subscribeTokenState: (listener: (change: AuthTokenStateChange) => void) => () => void;
  dispose: () => void;
};

export type StorageEventLike = { key: string | null; storageArea?: unknown };
export type StorageEventTarget = {
  addEventListener: (type: "storage", listener: (event: StorageEventLike) => void) => void;
  removeEventListener: (type: "storage", listener: (event: StorageEventLike) => void) => void;
};

export function createAuthPrincipalTracker(opts: {
  jwtKey: string;
  subscribeWrites: (listener: AuthStorageWriteListener) => () => void;
  readDurable: (key: string) => Promise<string | null>;
  /** Defaults to the browser globals; injected for tests and headless hosts. */
  localStorage?: (Pick<Storage, "getItem"> & Partial<Pick<Storage, "setItem">>) | null;
  eventTarget?: StorageEventTarget | null;
  /** The object native storage events carry (window.localStorage). Events for another area are ignored. */
  nativeStorageArea?: unknown;
}): AuthPrincipalTracker {
  const { jwtKey } = opts;
  const getLocal = () => opts.localStorage === undefined
    ? (typeof localStorage !== "undefined" ? localStorage : null)
    : opts.localStorage;
  let boundTarget: StorageEventTarget | null = null;
  let disposed = false;
  function currentTarget(): StorageEventTarget | null {
    try {
      return opts.eventTarget === undefined
        ? (typeof window !== "undefined" ? (window as unknown as StorageEventTarget) : null)
        : opts.eventTarget;
    } catch {
      return null;
    }
  }
  function syncTarget(): void {
    if (disposed) return;
    const nextTarget = currentTarget();
    if (nextTarget === boundTarget) return;
    boundTarget?.removeEventListener("storage", onStorage);
    boundTarget = nextTarget;
    boundTarget?.addEventListener("storage", onStorage);
  }

  const listeners = new Set<(change: AuthPrincipalChange) => void>();
  const tokenListeners = new Set<(change: AuthTokenStateChange) => void>();
  const inaccessible = Symbol("localStorage unreadable");
  let epoch = 0;
  let writeRevision = 0;
  let signedOutByWrite = false;
  let principal: string | null = null;
  let durableState: AuthTokenState = "absent";
  let tokenState: AuthTokenState = "absent";
  let resolving: Promise<string | null> | undefined;
  let parsedToken: string | null = null;
  let parsedPrincipal: string | null = null;

  function readLocal() {
    try { return getLocal()?.getItem(jwtKey) ?? null; } catch { return inaccessible; }
  }

  function parse(token: string) {
    if (token !== parsedToken) {
      parsedToken = token;
      parsedPrincipal = parseAccessIdentity(token)?.principalId ?? null;
    }
    return parsedPrincipal;
  }

  const held = (state: AuthTokenState) => state === "unreadable" || state === "unparsable";

  function apply(next: string | null, nextState: AuthTokenState, source: AuthChangeSource, trackPrincipal: boolean) {
    const prevState = tokenState;
    tokenState = nextState;
    if (trackPrincipal && next !== principal) {
      const previous = principal;
      principal = next;
      const change = { epoch: ++epoch, previous, next, source };
      for (const listener of listeners) {
        try { listener(change); } catch (error) { console.error("[auth principal] listener failed", error); }
      }
    }
    if (prevState !== nextState && (held(prevState) || held(nextState))) {
      for (const listener of tokenListeners) {
        try { listener({ tokenState: nextState, source }); } catch (error) { console.error("[auth principal] listener failed", error); }
      }
    }
    return next;
  }

  function inspect(local: ReturnType<typeof readLocal>, track: boolean) {
    if (local === inaccessible) return apply(principal, "unreadable", "sibling", track);
    if (local === null) return apply(durableState === "absent" && !track ? null : principal, durableState, "sibling", false);
    durableState = "absent";
    const named = parse(local);
    if (named) signedOutByWrite = false;
    return apply(named ?? principal, named ? "named" : "unparsable", "sibling", track || (named !== null && held(tokenState)));
  }

  function resolve() {
    const local = readLocal();
    if (local !== null) return Promise.resolve(inspect(local, false));
    if (signedOutByWrite) return Promise.resolve(apply(null, "absent", "sibling", false));
    if (resolving) return resolving;
    const startEpoch = epoch;
    const startWrite = writeRevision;
    const read = async () => {
      let durable: string | null;
      try { durable = await opts.readDurable(jwtKey); }
      catch {
        if (!disposed && epoch === startEpoch && writeRevision === startWrite && readLocal() === null) {
          durableState = "unreadable";
          apply(principal, durableState, "sibling", false);
        }
        return principal;
      }
      if (disposed || epoch !== startEpoch || writeRevision !== startWrite || readLocal() !== null) return principal;
      const found = durable === null ? null : parse(durable);
      durableState = durable === null ? "absent" : found ? "named" : "unparsable";
      if (found && durable !== null) {
        try { getLocal()?.setItem?.(jwtKey, durable); } catch {}
      }
      return apply(held(durableState) ? principal : found, durableState, "sibling", true);
    };
    const pending = read().finally(() => { if (resolving === pending) resolving = undefined; });
    resolving = pending;
    return pending;
  }

  const initial = readLocal();
  if (typeof initial === "string") principal = parse(initial);
  tokenState = initial === inaccessible ? "unreadable"
    : initial === null ? "absent" : principal ? "named" : "unparsable";

  const onStorage = (event: StorageEventLike) => {
    let nativeArea = opts.nativeStorageArea;
    try { nativeArea ??= getLocal(); } catch {}
    if (nativeArea && event.storageArea !== undefined && event.storageArea !== nativeArea) return;
    if (event.key === null) { void resolve(); return; }
    if (event.key !== jwtKey) return;
    const local = readLocal();
    if (local === null) {
      writeRevision++;
      durableState = "absent";
      apply(null, "absent", "sibling", true);
    } else inspect(local, true);
  };
  syncTarget();
  const unsubscribeWrites = opts.subscribeWrites((key, value, source = "own") => {
    if (key !== null && key !== jwtKey) return;
    writeRevision++;
    durableState = "absent";
    const found = value === null ? null : parse(value);
    if (source === "own" && value === null) signedOutByWrite = true;
    else if (found) signedOutByWrite = false;
    const local = readLocal();
    const next = value === null ? null : found ?? principal;
    const nextState = local === inaccessible ? "unreadable"
      : value === null ? "absent" : found ? "named" : "unparsable";
    if (local === null && found) durableState = "named";
    apply(next, nextState, source, true);
  });

  return {
    current: () => inspect(readLocal(), false),
    snapshot: () => principal,
    tokenState: () => { inspect(readLocal(), false); return tokenState; },
    epoch: () => epoch,
    resolve,
    check: () => {
      syncTarget();
      const local = readLocal();
      if (local === null) void resolve();
      else inspect(local, true);
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    subscribeTokenState: (listener) => {
      tokenListeners.add(listener);
      return () => { tokenListeners.delete(listener); };
    },
    dispose: () => {
      disposed = true;
      boundTarget?.removeEventListener("storage", onStorage);
      boundTarget = null;
      unsubscribeWrites();
      listeners.clear();
      tokenListeners.clear();
    },
  };
}

/** The tracker's epoch as React state: subscribe once, re-render per principal change. */
export function useAuthPrincipalEpoch(tracker: AuthPrincipalTracker): number {
  return useSyncExternalStore(
    (onChange) => tracker.subscribe(() => onChange()),
    () => tracker.epoch(),
    () => tracker.epoch(),
  );
}

export function useAuthPrincipal(tracker: AuthPrincipalTracker): { principalId: string | null; epoch: number } {
  const epoch = useAuthPrincipalEpoch(tracker);
  return { principalId: tracker.current(), epoch };
}

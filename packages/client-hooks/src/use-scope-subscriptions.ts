import { useServerAuthenticated } from "./use-server-auth-settled";
import type { PlatformStoreInternals } from "@platform/engine";
import { getStorePersistence } from "@codecast/client-store/store-persistence";
import { useCallback, useMemo, useRef } from "react";
import { useConvex } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { whileWindowVisible } from "@codecast/client-models/window-visible-work";
import {
  activeTabPaths,
  findEntityRow,
  viewTargetPaths,
} from "@codecast/client-store/scope-subscription-candidates";
import { SCOPE_HEADS_CHUNK_COUNT } from "@codecast/client-store/scope-subscriptions";
import { useInboxStore } from "@codecast/client-store/inbox-store";
import type { ScopeEntry } from "@codecast/client-store/scope-sync-state";
import { makeCollectionSig } from "@codecast/client-store/wake-sig";
import { onSyncWake } from "./sync-wake";
import { useIsSyncHost } from "./use-sync-role";
import { useQueryNoThrow } from "./use-query-no-throw";
import { useWatchEffect } from "./use-watch-effect";

import {
  readScopeHeads,
  type HeadsReply,
  type ScopeHeadsWake,
} from "@codecast/client-models/sync-heads";

function fnvMix(hash: number, str: string): number {
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash;
}

function hashList(parts: readonly string[]): string {
  let h1 = 2166136261;
  let h2 = 33554467;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    h1 = fnvMix(h1 ^ 0x9e, p);
    h2 = fnvMix(h2 ^ (i + 1), p);
  }
  return `${h1.toString(36)}:${h2.toString(36)}:${parts.length}`;
}

function makeArrayDigest<T>(
  project: (item: T) => string,
): (arr: readonly T[] | undefined) => string {
  const cache = new WeakMap<object, string>();
  return (arr) => {
    if (!Array.isArray(arr) || arr.length === 0) return "0";
    const hit = cache.get(arr);
    if (hit !== undefined) return hit;
    let h1 = 2166136261;
    let h2 = 33554467;
    for (let i = 0; i < arr.length; i++) {
      const item = arr[i];
      const s =
        item && typeof item === "object" ? project(item) : String(item ?? "");
      h1 = fnvMix(h1 ^ 0x7f, s);
      h2 = fnvMix(h2 ^ (i + 1), s);
    }
    const out = `${h1.toString(36)}:${h2.toString(36)}:${arr.length}`;
    cache.set(arr, out);
    return out;
  };
}

const layoutCache = new WeakMap<object, string>();
function layoutDigest(layout: any): string {
  if (!layout || typeof layout !== "object") return "";
  const hit = layoutCache.get(layout);
  if (hit !== undefined) return hit;
  const out = hashList([JSON.stringify(layout)]);
  layoutCache.set(layout, out);
  return out;
}

const peerViewsCache = new WeakMap<object, string>();
function peerViewsDigest(
  peerViews: Record<string, string[]> | undefined,
): string {
  if (!peerViews || typeof peerViews !== "object") return "0";
  const hit = peerViewsCache.get(peerViews);
  if (hit !== undefined) return hit;
  const entries: string[] = [];
  for (const peerId in peerViews) {
    const scopes = peerViews[peerId];
    if (Array.isArray(scopes) && scopes.length > 0) {
      entries.push(`${peerId}:${scopes.join(",")}`);
    }
  }
  entries.sort();
  const out = entries.length ? hashList(entries) : "0";
  peerViewsCache.set(peerViews, out);
  return out;
}

const revocationsCache = new WeakMap<object, string>();
function revocationsDigest(
  revocations: Record<string, ScopeEntry> | undefined,
): string {
  if (!revocations || typeof revocations !== "object") return "0";
  const hit = revocationsCache.get(revocations);
  if (hit !== undefined) return hit;
  const entries = Object.entries(revocations).flatMap(([key, entry]) =>
    entry.denyUntil === null ? [] : [`${key}:${entry.denyUntil}`],
  );
  entries.sort();
  const out = entries.length ? hashList(entries) : "0";
  revocationsCache.set(revocations, out);
  return out;
}

const projectsSig = makeCollectionSig<any>(
  (p) =>
    `${p._id ?? ""}|${p.short_id ?? ""}|${p.user_id ?? ""}|${p.owner_role_id ?? ""}|${p.workspace ?? ""}|${p.starred ? 1 : 0}|${p.is_favorite ? 1 : 0}`,
);
const rolesSig = makeCollectionSig<any>(
  (r) =>
    `${r._id ?? ""}|${r.host_user_id ?? ""}|${r.status ?? ""}|${(r.scope?.project_ids ?? []).join(",")}`,
);
const channelsSig = makeCollectionSig<any>(
  (c) =>
    `${c._id ?? ""}|${c.archived_at ?? ""}|${c.workspace ?? ""}|${c.kind ?? ""}`,
);
const readsSig = makeCollectionSig<any>(
  (r) => `${r.channel_id ?? ""}|${r.notify_level ?? ""}|${r.updated_at ?? 0}`,
);
const teamsDigest = makeArrayDigest<any>(
  (t) =>
    `${t._id ?? ""}:${t.features?.chat ?? ""}:${t.policy?.regulated_data ?? ""}`,
);
const railDigest = makeArrayDigest<any>(
  (r) => `${r.channel_id ?? ""}:${r.joined ? 1 : 0}:${r.notify_level ?? ""}`,
);
const pinsDigest = makeArrayDigest<any>((p) => `${p.kind ?? ""}:${p.id ?? ""}`);
const visitsDigest = makeArrayDigest<any>(
  (v) => `${v.kind ?? ""}:${v.key ?? ""}:${v.path ?? ""}:${v.ts ?? 0}`,
);

function activeEntityDigest(s: any, paths: readonly string[]): string {
  if (paths.length === 0) return "";
  const parts: string[] = [];
  for (const rawPath of paths) {
    const clean = rawPath.split(/[?#]/)[0];
    const m = clean.match(/^\/(tasks|docs|plans)\/([^/]+)/);
    if (!m) continue;
    const [, kind, refEncoded] = m;
    let ref = refEncoded;
    try {
      ref = decodeURIComponent(refEncoded);
    } catch {
      continue;
    }
    const row =
      kind === "tasks"
        ? findEntityRow(s.tasks, ref)
        : kind === "docs"
          ? findEntityRow(s.docs, ref, s.docDetails)
          : findEntityRow(s.plans, ref);
    parts.push(
      row
        ? `${kind}:${ref}:${row._id ?? ""}:${row.home_scope ?? ""}:${row.project_id ?? ""}:${row.workspace ?? ""}`
        : `${kind}:${ref}:missing`,
    );
  }
  return parts.length ? hashList(parts) : "";
}

export function scopeInputsSig(s: any): string {
  const userId = s.currentUser?._id ? String(s.currentUser._id) : "";
  const activeTab =
    Array.isArray(s.tabs) && s.activeTabId
      ? s.tabs.find((t: any) => t?.id === s.activeTabId)
      : undefined;
  const activeTabOnly = activeTab
    ? { activeTabId: s.activeTabId, tabs: [activeTab] }
    : { activeTabId: s.activeTabId, tabs: [] };
  const targetPaths = viewTargetPaths(s);
  const paths = [...activeTabPaths(activeTabOnly), ...targetPaths];
  const activeTabHash = activeTab
    ? `${activeTab.id ?? ""}:${activeTab.path ?? ""}:${layoutDigest(activeTab.layout)}`
    : "";
  return hashList([
    userId,
    teamsDigest(s.teams),
    projectsSig(s.projects ?? {}),
    rolesSig(s.viewerRoles ?? {}),
    channelsSig(s.chatChannels ?? {}),
    readsSig(s.chatReads ?? {}),
    railDigest(s.chatRail),
    pinsDigest(s.clientState?.ui?.sidebar_pins),
    visitsDigest(s.recentVisits),
    String(s.activeTabId ?? ""),
    activeTabHash,
    targetPaths.length ? hashList(targetPaths) : "",
    activeEntityDigest(s, paths),
    peerViewsDigest(s.scopeSubscriptions?.peerViews),
    revocationsDigest(s.scopeMachine),
  ]);
}

export function makeScopeRunQueue() {
  let all = false;
  let scopes: Set<string> | null = null;
  return {
    add(next?: readonly string[]) {
      if (next) {
        if (!all) {
          scopes ??= new Set();
          for (const s of next) scopes.add(s);
        }
      } else {
        all = true;
        scopes = null;
      }
    },
    take(): string[] | undefined {
      const out = all ? undefined : scopes ? [...scopes] : undefined;
      all = false;
      scopes = null;
      return out;
    },
    clear() {
      all = false;
      scopes = null;
    },
  };
}

export function scopedCatchUpScopes(
  store: any,
  scopes?: readonly string[],
): string[] {
  if (scopes) return [...scopes];
  return Object.keys(store.scopeSubscriptions?.active ?? {});
}

function attachScopeGraceTimer(initialExpiry: number | null): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let nextExpiry = initialExpiry;
  const clear = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const scheduleGrace = (resumed: boolean) => {
    if (disposed) return () => {};
    if (resumed) {
      const res = useInboxStore
        .getState()
        .reconcileScopeSubscriptions(Date.now());
      nextExpiry = res.nextGraceExpiryAt;
    }
    clear();
    if (!disposed && nextExpiry !== null) {
      timer = setTimeout(
        () => {
          if (disposed) return;
          const res = useInboxStore
            .getState()
            .reconcileScopeSubscriptions(Date.now());
          nextExpiry = res.nextGraceExpiryAt;
          if (!disposed && nextExpiry !== null) scheduleGrace(false);
        },
        Math.max(0, nextExpiry - Date.now()),
      );
    }
    return clear;
  };
  const stopVisible = whileWindowVisible((resumed) => scheduleGrace(resumed));
  return () => {
    disposed = true;
    clear();
    stopVisible();
  };
}

function startScopeProtection(follower: boolean, releaseHost?: () => void) {
  const store = useInboxStore.getState() as ReturnType<
    typeof useInboxStore.getState
  > &
    PlatformStoreInternals;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const seed = async () => {
    if (
      await store._seedOutboxProtection?.(() =>
        getStorePersistence().loadOutboxStrict(),
      )
    )
      return;
    if (!stopped) retry = setTimeout(seed, 1000);
  };
  const releaseFollower = (keys?: readonly string[]) => {
    const state = useInboxStore.getState();
    if (follower && state.syncRole === "follower")
      state.releaseFollowerScopeRows(
        keys ?? Object.keys(state.scopeRecords.deferred),
      );
  };
  const unsubscribe = follower
    ? useInboxStore.subscribe((next, previous) => {
        if (
          next.pending !== previous.pending ||
          next.scopeViewTargets !== previous.scopeViewTargets
        )
          releaseFollower();
      })
    : undefined;
  if (follower) store._setProtectionReleased?.(releaseFollower);
  const protectionReady = () => {
    if (follower) releaseFollower();
    else {
      useInboxStore.getState().reconcileScopeSubscriptions(Date.now());
      releaseHost?.();
    }
  };
  store._setProtectionReady?.(protectionReady);
  if (store._isOutboxProtectionReady?.()) protectionReady();
  const visible = () => {
    if (globalThis.document?.visibilityState !== "visible") return;
    void store
      ._reconcileOutbox?.(() => getStorePersistence().loadOutboxStrict())
      .catch(() => {});
  };
  globalThis.document?.addEventListener("visibilitychange", visible);
  void seed();
  return () => {
    globalThis.document?.removeEventListener("visibilitychange", visible);
    stopped = true;
    clearTimeout(retry);
    store._setProtectionReady?.(null);
    if (follower) store._setProtectionReleased?.(null);
    unsubscribe?.();
  };
}

export function useScopeSubscriptions(opts?: {
  enabled?: boolean;
  releaseProtectedRows?: () => void;
  onChunkWake?: (wake: ScopeHeadsWake) => void;
}): {
  enabled: boolean;
  active: boolean;
  activeScopes: string[];
  chunks: string[][];
  chunkHeads: Array<HeadsReply | undefined>;
} {
  const enabled = opts?.enabled ?? true;
  const isSyncHost = useIsSyncHost();
  const hydrated = useInboxStore((s) => s.clientStateInitialized);
  const principal = useInboxStore((s) => s.currentUser?._id);
  const active = enabled && isSyncHost && hydrated && !!principal;

  const inputsSig = useInboxStore((s) => (active ? scopeInputsSig(s) : ""));
  const chunks = useInboxStore((s) => s.scopeSubscriptions.chunks);

  useWatchEffect(
    () =>
      hydrated && principal
        ? startScopeProtection(!isSyncHost, opts?.releaseProtectedRows)
        : undefined,
    [hydrated, principal, isSyncHost, opts?.releaseProtectedRows],
  );

  useWatchEffect(() => {
    if (!active) return;
    const initial = useInboxStore
      .getState()
      .reconcileScopeSubscriptions(Date.now());
    return attachScopeGraceTimer(initial.nextGraceExpiryAt);
  }, [active, inputsSig]);

  const subArgs = (chunk: readonly string[] | undefined) =>
    active && chunk && chunk.length > 0
      ? { scopes: [...chunk] }
      : ("skip" as const);

  const h0 = useQueryNoThrow(api.syncLog.getHeads, subArgs(chunks[0]));
  const h1 = useQueryNoThrow(api.syncLog.getHeads, subArgs(chunks[1]));
  const h2 = useQueryNoThrow(api.syncLog.getHeads, subArgs(chunks[2]));
  const h3 = useQueryNoThrow(api.syncLog.getHeads, subArgs(chunks[3]));
  const chunkHeads = useMemo(
    () => [h0.data, h1.data, h2.data, h3.data],
    [h0.data, h1.data, h2.data, h3.data],
  );

  const prevChunkDataRef = useRef<Array<unknown>>([
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
  const onChunkWake = opts?.onChunkWake;

  useWatchEffect(() => {
    if (!active) {
      prevChunkDataRef.current = [undefined, undefined, undefined, undefined];
      return;
    }
    for (let i = 0; i < SCOPE_HEADS_CHUNK_COUNT; i++) {
      const nextData = chunkHeads[i];
      if (nextData !== undefined && nextData !== prevChunkDataRef.current[i]) {
        prevChunkDataRef.current[i] = nextData;
        const chunkScopes = chunks[i];
        if (chunkScopes?.length) {
          onChunkWake?.(readScopeHeads(chunkScopes, nextData));
        }
      } else if (nextData === undefined) {
        prevChunkDataRef.current[i] = undefined;
      }
    }
  }, [active, chunkHeads, chunks, onChunkWake]);

  const activeScopes = useMemo(
    () => (active ? chunks.flat() : []),
    [active, chunks],
  );

  return {
    enabled,
    active,
    activeScopes,
    chunks,
    chunkHeads,
  };
}

export function buildCatchUpRunner(
  convex: any,
  deps: {
    runCatchUp: (
      convex: any,
      account: AbortSignal,
      opts?: { scopes?: readonly string[] },
    ) => Promise<void>;
    beginInflight: () => () => void;
    replaySignal: (convex: any) => AbortSignal;
    resetLanes: (convex: any) => void;
  },
  opts: { onError?: (e: unknown) => void; onSettled?: () => void } = {},
) {
  let running = false;
  let rerun = false;
  const queue = makeScopeRunQueue();
  const run = (scopes?: readonly string[]) => {
    if (running) {
      rerun = true;
      queue.add(scopes);
      return;
    }
    running = true;
    const release = deps.beginInflight();
    const account = deps.replaySignal(convex);
    deps
      .runCatchUp(convex, account, scopes ? { scopes } : undefined)
      .catch((error) => {
        if (account.aborted) return;
        if (opts.onError) opts.onError(error);
        else console.warn("[syncLog] catch-up failed", error);
      })
      .finally(() => {
        release();
        running = false;
        opts.onSettled?.();
        if (rerun) {
          rerun = false;
          run(queue.take());
        }
      });
  };
  return Object.assign(run, {
    cancel() {
      rerun = false;
      queue.clear();
      deps.resetLanes(convex);
    },
  });
}

export function useScopedSyncChangeFeed<
  R extends ((scopes?: readonly string[]) => void) & {
    cancel: () => void;
    wakeEdge?: () => void;
    setAuthenticated?: (value: boolean) => void;
    releaseProtectedRows?: () => void;
    noteHeads?: (wake: ScopeHeadsWake) => void;
    forgetHeads?: () => void;
  },
>(
  makeRunner: (convex: any) => R,
  onResetReplay: (convex: any) => void,
  ticks: { debounceMs: number; tickMs: number },
): void {
  const convex = useConvex();
  const authenticated = useServerAuthenticated();
  const hydrated = useInboxStore((s) => s.clientStateInitialized);
  const isSyncHost = useIsSyncHost();
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const queue = useMemo(() => makeScopeRunQueue(), []);
  const run = useMemo(() => makeRunner(convex), [convex, makeRunner]);

  const trailingRef = useRef(false);
  const scheduleRun = useMemo(() => {
    const fire = () => {
      trailingRef.current = false;
      run(queue.take());
      debounceRef.current = setTimeout(() => {
        debounceRef.current = null;
        if (trailingRef.current) fire();
      }, ticks.debounceMs);
    };
    return (scopes?: readonly string[]) => {
      queue.add(scopes);
      if (debounceRef.current) {
        trailingRef.current = true;
        return;
      }
      fire();
    };
  }, [queue, run, ticks.debounceMs]);

  const onChunkWake = useCallback(
    (wake: ScopeHeadsWake) => {
      run.noteHeads?.(wake);
      scheduleRun(wake.scopes);
    },
    [run, scheduleRun],
  );
  const { activeScopes, active } = useScopeSubscriptions({
    onChunkWake,
    releaseProtectedRows: run.releaseProtectedRows,
  });
  const wasAuthenticated = useRef(authenticated);
  useWatchEffect(() => {
    const signedIn = authenticated && !wasAuthenticated.current;
    wasAuthenticated.current = authenticated;
    run.setAuthenticated?.(authenticated);
    if (signedIn && hydrated && isSyncHost) {
      run.wakeEdge?.();
      run();
    }
  }, [authenticated, hydrated, isSyncHost, run]);
  useWatchEffect(() => {
    if (active && authenticated) scheduleRun();
  }, [active, activeScopes, authenticated, scheduleRun]);

  useWatchEffect(() => {
    if (!hydrated || !isSyncHost) return;
    const runAll = () => run();
    useInboxStore.getState().reconcileScopeSubscriptions(Date.now());
    runAll();
    const id = setInterval(runAll, ticks.tickMs);
    const doc = typeof document !== "undefined" ? document : undefined;
    const win = typeof window !== "undefined" ? window : undefined;
    const onEdge = () => {
      run.wakeEdge?.();
      runAll();
    };
    const onVisible = () => {
      if (doc?.visibilityState === "visible") onEdge();
    };
    doc?.addEventListener?.("visibilitychange", onVisible);
    win?.addEventListener?.("focus", runAll);
    win?.addEventListener?.("online", onEdge);
    const offWake = onSyncWake(runAll);
    const offAccount = useInboxStore.subscribe((next, previous) => {
      if (next.currentUser?._id === previous.currentUser?._id) return;
      run.forgetHeads?.();
      if (debounceRef.current) {
        clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }
      trailingRef.current = false;
      queue.clear();
      onResetReplay(convex);
      useInboxStore.getState().reconcileScopeSubscriptions(Date.now());
      if (next.currentUser?._id) onEdge();
    });
    return () => {
      offAccount();
      run.cancel();
      clearInterval(id);
      if (debounceRef.current) {
        clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }
      trailingRef.current = false;
      queue.clear();
      offWake();
      doc?.removeEventListener?.("visibilitychange", onVisible);
      win?.removeEventListener?.("focus", runAll);
      win?.removeEventListener?.("online", onEdge);
    };
  }, [convex, hydrated, isSyncHost, onResetReplay, queue, run, ticks.tickMs]);
}

import { isConvexId } from "@codecast/entities";
import { useConvex } from "convex/react";
import { useInboxStore } from "@codecast/client-store/inbox-store";
import {
  openScopeRows,
  removedRowsWindowId,
} from "@codecast/client-store/removed-rows";
import { activeRevokedScopes } from "@codecast/client-store/scope-revocation-gate";
import {
  inboxReplaySignal,
  withReplayTimeout,
} from "@codecast/client-models/inbox-replay-lane";
import {
  batchGet,
  type Collection,
  UnauthenticatedByIds,
} from "./sync-feed-rows";
import { useServerAuthenticated } from "./use-server-auth-settled";
import { useWatchEffect } from "./use-watch-effect";

export function useRemovedScopeProbes() {
  const convex = useConvex();
  const viewer = useInboxStore((s) => s.currentUser?._id);
  const ready = useInboxStore((s) => s.clientStateInitialized);
  const authenticated = useServerAuthenticated();

  useWatchEffect(() => {
    if (!viewer || !ready || !authenticated) return;
    const root = new AbortController();
    const signal = AbortSignal.any([root.signal, inboxReplaySignal(convex)]);
    const prefix = removedRowsWindowId() + ":";
    const sent = new WeakSet<object>();
    const opened = new Set<string>();
    const inFlight = new Map<string, AbortController>();
    const retry = new Map<
      string,
      { count: number; timer?: ReturnType<typeof setTimeout> }
    >();
    const visible = () =>
      typeof document === "undefined" || document.visibilityState !== "hidden";
    let scanning = false;

    function scan(state: ReturnType<typeof useInboxStore.getState>) {
      if (scanning || signal.aborted || state.currentUser?._id !== viewer)
        return;
      scanning = true;
      try {
        const open = openScopeRows(state);
        const revoked = activeRevokedScopes(state);
        if (visible()) {
          for (const key of opened) if (!open.has(key)) opened.delete(key);
          for (const key of open) {
            if (opened.has(key)) continue;
            opened.add(key);
            const [collection, id] = key.split(":") as [
              Exclude<Collection, "sessions">,
              string,
            ];
            if (
              isConvexId(id) &&
              !state[collection]?.[id] &&
              !state.removedRows[prefix + key]
            )
              state.beginOpenScopeProbe(collection, id);
          }
          state = useInboxStore.getState();
        }
        for (const row of Object.values(state.removedRows)) {
          if (!row._id.startsWith(prefix)) continue;
          const key = row._id.slice(prefix.length);
          const collection = key.slice(0, key.indexOf(":")) as Exclude<
            Collection,
            "sessions"
          >;
          if (
            !open.has(key) ||
            revoked?.has(row.scope) ||
            state[collection]?.[row.row._id]
          ) {
            state.closeRemovedScopeRow(key);
            continue;
          }
          if (row.mark !== "probing" || sent.has(row) || !visible()) continue;
          sent.add(row);
          const controller = new AbortController();
          inFlight.set(row._id, controller);
          const operation = AbortSignal.any([signal, controller.signal]);
          const id = row.row._id;
          void withReplayTimeout(operation, (request) =>
            batchGet(convex, collection, [id], request),
          )
            .then((found) => {
              if (operation.aborted) return;
              const current = useInboxStore.getState();
              if (current.currentUser?._id !== viewer) return;
              const returned = found.find((value) => value._id === id);
              if (row.bootProbe && returned) {
                if (current.removedRows[row._id] !== row) return;
                current.syncTable(collection, [returned], { isDelta: true });
                current.applyRemovedRowProbe(row, {
                  status: "ok",
                  outcome: "present",
                });
                return;
              }
              current.applyRemovedRowProbe(
                row,
                returned
                  ? {
                      status: "ok",
                      outcome: "moved",
                      movedTo: `/${collection}/${encodeURIComponent(returned.short_id ?? id)}`,
                    }
                  : { status: "ok", outcome: "deleted" },
              );
            })
            .catch((error: unknown) => {
              if (operation.aborted) return;
              const count = (retry.get(row._id)?.count ?? 0) + 1;
              if (count > 6) {
                retry.set(row._id, { count });
                return;
              }
              const delay =
                error instanceof UnauthenticatedByIds
                  ? count === 1
                    ? 0
                    : 1000 * 2 ** (count - 2)
                  : 1000 * Math.min(16, 2 ** (count - 1));
              const timer = setTimeout(() => {
                sent.delete(row);
                scan(useInboxStore.getState());
              }, delay);
              retry.set(row._id, { count, timer });
            })
            .finally(() => {
              if (inFlight.get(row._id) === controller)
                inFlight.delete(row._id);
            });
        }
        for (const [key, active] of inFlight) {
          if (state.removedRows[key]?.mark === "probing") continue;
          active.abort();
          inFlight.delete(key);
        }
      } finally {
        scanning = false;
      }
    }

    const wake = () => {
      if (!visible()) return;
      const state = useInboxStore.getState();
      for (const [key, { timer }] of retry) {
        clearTimeout(timer);
        if (state.removedRows[key]) sent.delete(state.removedRows[key]);
      }
      retry.clear();
      scan(state);
    };
    globalThis.document?.addEventListener?.("visibilitychange", wake);
    globalThis.window?.addEventListener?.("online", wake);
    scan(useInboxStore.getState());
    const unsubscribe = useInboxStore.subscribe((state, previous) => {
      if (
        state.removedRows !== previous.removedRows ||
        state.scopeViewTargets !== previous.scopeViewTargets ||
        state.scopeMachine !== previous.scopeMachine ||
        state.tasks !== previous.tasks ||
        state.docs !== previous.docs ||
        state.plans !== previous.plans ||
        state.projects !== previous.projects
      )
        scan(state);
    });
    return () => {
      unsubscribe();
      globalThis.document?.removeEventListener?.("visibilitychange", wake);
      globalThis.window?.removeEventListener?.("online", wake);
      for (const { timer } of retry.values()) clearTimeout(timer);
      root.abort();
    };
  }, [convex, viewer, ready, authenticated]);
}

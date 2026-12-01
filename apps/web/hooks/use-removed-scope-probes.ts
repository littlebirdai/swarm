import { useConvex } from "convex/react";
import { useInboxStore } from "../store/inboxStore";
import { openScopeRows, removedRowsWindowId } from "../store/removed-rows";
import { activeRevokedScopes } from "../store/scope-revocation-gate";
import { inboxReplaySignal, withReplayTimeout } from "./inbox-replay-lane";
import {
  batchGet,
  type Collection,
  UnauthenticatedByIds,
} from "./sync-feed-rows";
import { useServerAuthenticated } from "./useServerAuthSettled";
import { useWatchEffect } from "./useWatchEffect";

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
    const inFlight = new Map<string, AbortController>();
    let scanning = false;

    function scan(state: ReturnType<typeof useInboxStore.getState>) {
      if (scanning || signal.aborted || state.currentUser?._id !== viewer)
        return;
      scanning = true;
      try {
        const open = openScopeRows(state);
        const revoked = activeRevokedScopes(state);
        for (const row of Object.values(state.removedRows)) {
          if (!row._id.startsWith(prefix)) continue;
          const key = row._id.slice(prefix.length);
          if (!open.has(key) || revoked?.has(row.scope)) {
            state.closeRemovedScopeRow(key);
            continue;
          }
          if (row.mark !== "probing" || sent.has(row)) continue;
          sent.add(row);
          const controller = new AbortController();
          inFlight.set(row._id, controller);
          const operation = AbortSignal.any([signal, controller.signal]);
          const collection = key.slice(0, key.indexOf(":")) as Collection;
          const id = row.row._id;
          void withReplayTimeout(operation, (request) =>
            batchGet(convex, collection, [id], request),
          )
            .then((found) => {
              if (operation.aborted) return;
              const current = useInboxStore.getState();
              if (current.currentUser?._id !== viewer) return;
              const returned = found.find((value) => value._id === id);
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
              if (error instanceof UnauthenticatedByIds || operation.aborted)
                return;
              sent.delete(row);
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

    scan(useInboxStore.getState());
    const unsubscribe = useInboxStore.subscribe((state, previous) => {
      if (
        state.removedRows !== previous.removedRows ||
        state.scopeViewTargets !== previous.scopeViewTargets ||
        state.scopeMachine !== previous.scopeMachine
      )
        scan(state);
    });
    return () => {
      unsubscribe();
      root.abort();
    };
  }, [convex, viewer, ready, authenticated]);
}

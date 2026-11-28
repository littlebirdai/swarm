import { useSyncExternalStore } from "react";

const counts = new Map<string, { total: number; synced: number }>();
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function registerLiveTailSync(
  conversationId: string,
  synced: boolean,
): () => void {
  const entry = counts.get(conversationId) ?? { total: 0, synced: 0 };
  entry.total += 1;
  if (synced) entry.synced += 1;
  counts.set(conversationId, entry);
  notify();
  return () => {
    const current = counts.get(conversationId);
    if (!current) return;
    current.total -= 1;
    if (synced) current.synced -= 1;
    if (current.total <= 0) counts.delete(conversationId);
    notify();
  };
}

export function useLiveTailSynced(conversationId: string | null): boolean {
  return useSyncExternalStore(
    subscribe,
    () => {
      if (!conversationId) return true;
      const entry = counts.get(conversationId);
      return !entry || entry.synced > 0;
    },
    () => true,
  );
}

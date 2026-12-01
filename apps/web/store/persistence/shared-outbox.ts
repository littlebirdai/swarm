import type { OutboxEntry } from "@platform/engine";

type SharedOutboxUpdate =
  | { type: "outboxEnqueued"; id: string; rowKeys: string[] }
  | { type: "outboxRetired"; id: string };

type SharedOutboxWatcher = {
  keyOf: (entry: OutboxEntry) => string[];
  track: (id: string, keys: readonly string[]) => void;
  untrack: (id: string) => void;
};

let active:
  | {
      principal: string;
      channel: BroadcastChannel;
      watcher: SharedOutboxWatcher;
    }
  | undefined;

function isSharedOutboxUpdate(data: unknown): data is SharedOutboxUpdate {
  if (
    !data ||
    typeof data !== "object" ||
    !("type" in data) ||
    !("id" in data) ||
    typeof data.id !== "string"
  )
    return false;
  if (data.type === "outboxRetired") return true;
  return (
    data.type === "outboxEnqueued" &&
    "rowKeys" in data &&
    Array.isArray(data.rowKeys) &&
    data.rowKeys.every((key) => typeof key === "string")
  );
}

export function watchSharedOutbox(
  principal: string,
  watcher: SharedOutboxWatcher,
) {
  if (typeof BroadcastChannel === "undefined" || typeof window === "undefined")
    return;
  active?.channel.close();
  const channel = new BroadcastChannel(`codecast-outbox-v1:${principal}`);
  const binding = { principal, channel, watcher };
  active = binding;
  channel.onmessage = ({ data }: MessageEvent<unknown>) => {
    if (active !== binding || !isSharedOutboxUpdate(data)) return;
    if (data.type === "outboxEnqueued") watcher.track(data.id, data.rowKeys);
    else watcher.untrack(data.id);
  };
  return () => {
    channel.close();
    if (active === binding) active = undefined;
  };
}

export function broadcastOutboxPut(principal: string, entry: OutboxEntry) {
  if (active?.principal !== principal) return;
  active.channel.postMessage({
    type: "outboxEnqueued",
    id: entry.id,
    rowKeys: active.watcher.keyOf(entry),
  } satisfies SharedOutboxUpdate);
}

export function broadcastOutboxRetire(principal: string, id: string) {
  if (active?.principal !== principal) return;
  active.channel.postMessage({
    type: "outboxRetired",
    id,
  } satisfies SharedOutboxUpdate);
}

export function sharedOutboxWindowSlots() {
  return {
    get: () => ({ active }),
    set: (value: { active: typeof active }) => {
      active = value.active;
    },
    fresh: () => ({ active: undefined }),
  };
}

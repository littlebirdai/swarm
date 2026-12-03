import type {
  ReplicationChannel,
  ReplicationMessage,
  ReplicationUpdate,
} from "@platform/engine";
import { REPLICATED_STORE_KEYS } from "./clientSyncRegistry";
import { replicationTransport } from "./storage-transport";
import { isReplicationControlKey } from "./replication-key-groups";

type Hello = Extract<ReplicationMessage, { type: "hello" }>;
type Mut = Extract<ReplicationMessage, { type: "mut" }> & {
  detailInvalidation?: { settled?: { to: string } };
};
type ScopedHello = Hello & { keys: readonly string[] };
type Demand = { type: "demand"; from: string; keys: readonly string[] };
export type DemandSnapshot = {
  type: "demandSnapshot";
  hostId: string;
  seq: number;
  to: string;
  keys: readonly string[];
  updates: ReplicationUpdate[];
};
export type DemandSource = (
  keys: readonly string[],
) => { seq: number; updates: ReplicationUpdate[] } | undefined;
type ScopeSignal =
  | ScopedHello
  | Demand
  | Mut
  | { type: "presence"; from: string; hostId: string }
  | { type: "probe"; from: string; hostId: string }
  | { type: "rejoin"; to: string; hostId: string }
  | { type: "leave"; from: string }
  | { type: "host"; hostId: string };

const SCOPE_PULSE_MS = 2000;
const SCOPE_LEASE_MS = SCOPE_PULSE_MS * 3;
const SCOPE_PROBE_MS = 1000;
const SCOPE_PEER_LEASE_MS = 30_000;

function postScope(
  channel: BroadcastChannel,
  message: ScopeSignal | ReplicationMessage | DemandSnapshot,
) {
  try {
    channel.postMessage(message);
  } catch (error) {
    console.error("[replication] failed to post", error);
  }
}

export function scopedHostChannel(
  name: string,
  hostId: string,
  legacy: ReplicationChannel,
) {
  let control: BroadcastChannel | undefined;
  const peers = new Map<
    string,
    { keys: Set<string>; seen: number; channel: BroadcastChannel }
  >();

  let deliver: ((message: ReplicationMessage) => void) | undefined;
  let serve: DemandSource | undefined;
  const forget = (id: string) => {
    const peer = peers.get(id);
    peer?.channel.close();
    peers.delete(id);
    if (peer)
      deliver?.({ type: "leave", from: id } as unknown as ReplicationMessage);
  };
  const pulse = (channel: BroadcastChannel) => {
    for (const [id, peer] of peers) {
      if (Date.now() - peer.seen >= SCOPE_PEER_LEASE_MS) forget(id);
    }
    postScope(channel, { type: "host", hostId });
  };
  let heartbeat: ReturnType<typeof setInterval> | undefined;

  return {
    activate() {
      if (control) return;
      const active = new BroadcastChannel(`${name}:scope`);
      control = active;
      heartbeat = setInterval(() => pulse(active), SCOPE_PULSE_MS);
      pulse(active);
    },
    channel: {
      onMessage(callback) {
        deliver = callback;
        const stop = legacy.onMessage((message) => {
          if (message.type === "hello" && peers.has(message.from))
            forget(message.from);
          callback(message);
        });
        const active = control;
        const onScopeSignal = ({ data }: MessageEvent<ScopeSignal>) => {
          if (!active || data.type === "host" || data.type === "rejoin") return;
          if (data.type === "mut") {
            callback(data);
            return;
          }
          if (data.type === "leave") {
            if (typeof data.from === "string" && data.from.length > 0) {
              if (peers.has(data.from)) forget(data.from);
              else callback(data as unknown as ReplicationMessage);
            }
            return;
          }
          const peer = peers.get(data.from);
          if (peer) peer.seen = Date.now();
          if (data.type === "probe") {
            if (data.hostId === hostId)
              postScope(active, { type: "host", hostId });
            return;
          }
          if (data.type === "presence") {
            if (!peer && data.hostId === hostId)
              postScope(active, { type: "rejoin", to: data.from, hostId });
            return;
          }
          if (data.type === "demand") {
            if (!Array.isArray(data.keys)) return;
            const added = data.keys.filter((key) => !peer?.keys.has(key));
            const delta = peer && added.length ? serve?.(added) : undefined;
            if (!peer || (added.length && !delta)) {
              postScope(active, { type: "rejoin", to: data.from, hostId });
              return;
            }
            peer.keys = new Set(data.keys);
            if (delta)
              postScope(peer.channel, {
                type: "demandSnapshot",
                hostId,
                to: data.from,
                keys: added,
                ...delta,
              });
            return;
          }
          if (data.type !== "hello" || !Array.isArray(data.keys)) return;
          const keys = new Set(data.keys);
          peers.set(data.from, {
            keys,
            seen: Date.now(),
            channel:
              peer?.channel ??
              new BroadcastChannel(`${name}:scope:${data.from}`),
          });
          callback(data);
        };
        active?.addEventListener("message", onScopeSignal);
        return () => {
          if (deliver === callback) deliver = undefined;
          stop();
          active?.removeEventListener("message", onScopeSignal);
        };
      },
      post(message) {
        if (message.type === "mut") {
          const target = (message as Mut).detailInvalidation?.settled?.to;
          const peer = target && peers.get(target);
          if (peer) {
            postScope(peer.channel, message);
            return;
          }
        }
        if ("to" in message) {
          const peer = peers.get(message.to);
          if (peer) {
            postScope(
              peer.channel,
              message.type === "snapshotChunk"
                ? {
                    ...message,
                    updates: message.updates.filter(
                      ({ key }) =>
                        peer.keys.has(key) || isReplicationControlKey(key),
                    ),
                  }
                : message,
            );
            return;
          }
        }
        legacy.post(message);
        if (message.type !== "update") return;
        for (const peer of peers.values())
          postScope(peer.channel, {
            ...message,
            updates: message.updates.filter(
              ({ key }) => peer.keys.has(key) || isReplicationControlKey(key),
            ),
          });
      },
    } satisfies ReplicationChannel,
    serveDemand(source: DemandSource) {
      serve = source;
    },
    close() {
      clearInterval(heartbeat);
      control?.close();
      for (const id of peers.keys()) forget(id);
    },
  };
}

export function scopedFollowerChannel(
  name: string,
  selfId: string,
  keys: () => Iterable<string>,
  legacyTransport: () => ReturnType<typeof replicationTransport>,
  onDemandSnapshot?: (message: DemandSnapshot) => void,
) {
  const control = new BroadcastChannel(`${name}:scope`);
  const addressed = new BroadcastChannel(`${name}:scope:${selfId}`);
  let legacy: ReturnType<typeof replicationTransport> | undefined;
  let fallback: ReturnType<typeof setTimeout> | undefined;
  let hello: ScopedHello | undefined;
  let modernHost: string | undefined;
  let receiver: ((message: ReplicationMessage) => void) | undefined;
  let closed = false;
  const resetHost = (hostId: string) =>
    receiver?.({
      type: "update",
      hostId,
      seq: 0,
      origin: hostId,
      updates: [],
    });
  const receive = (message: ReplicationMessage) => {
    const pending = hello;
    receiver?.(message);
    if (
      pending &&
      pending === hello &&
      ((message.type === "snapshot" && message.to === selfId) ||
        (message.type === "snapshotChunk" &&
          message.request === pending.snapshotRequest &&
          message.done))
    )
      hello = undefined;
  };
  let probing = false;
  const refresh = (delay: number) => {
    clearTimeout(fallback);
    probing = false;
    fallback = setTimeout(() => {
      if (!modernHost || probing) {
        abandonHost();
        return;
      }
      probing = true;
      postScope(control, { type: "probe", from: selfId, hostId: modernHost });
      fallback = setTimeout(abandonHost, SCOPE_PROBE_MS);
    }, delay);
  };
  const abandonHost = () => {
    const wasScoped = modernHost !== undefined;
    modernHost = undefined;
    if (!legacy) {
      legacy = legacyTransport();
      legacy.channel.onMessage((message) => {
        if (!modernHost) receive(message);
      });
    }
    const pending = hello;
    if (wasScoped) resetHost("");
    if (pending && pending === hello) legacy.channel.post(pending);
  };
  const onControl = ({ data }: MessageEvent<ScopeSignal>) => {
    if (data.type === "rejoin") {
      if (data.to === selfId && data.hostId === modernHost) resetHost("");
      return;
    }
    if (data.type !== "host") return;
    const changed = modernHost !== data.hostId;
    modernHost = data.hostId;
    refresh(SCOPE_LEASE_MS);
    if (changed) {
      const pending = hello;
      resetHost(data.hostId);
      if (pending && pending === hello) postScope(control, pending);
    } else {
      postScope(control, {
        type: "presence",
        from: selfId,
        hostId: data.hostId,
      });
    }
  };
  const onAddressed = ({
    data,
  }: MessageEvent<ReplicationMessage | DemandSnapshot>) => {
    if (data.type === "demandSnapshot") {
      if (data.to === selfId && data.hostId === modernHost) {
        refresh(SCOPE_LEASE_MS);
        onDemandSnapshot?.(data);
      }
      return;
    }
    if (data.type === "mut") {
      receive(data);
      return;
    }
    if (
      data.type !== "update" &&
      data.type !== "snapshotChunk" &&
      data.type !== "snapshot"
    )
      return;
    if (modernHost && data.hostId !== modernHost) return;
    if (modernHost) refresh(SCOPE_LEASE_MS);
    if (
      data.type === "snapshotChunk" &&
      data.request !== hello?.snapshotRequest
    )
      return;
    if (data.type === "snapshotChunk" || data.type === "snapshot") {
      modernHost = data.hostId;
      refresh(SCOPE_LEASE_MS);
      legacy?.close();
      legacy = undefined;
    }
    receive(data);
  };
  control.addEventListener("message", onControl);
  addressed.addEventListener("message", onAddressed);
  refresh(SCOPE_PULSE_MS);

  return {
    channel: {
      post(message) {
        if (message.type === "hello") {
          hello = { ...message, keys: [...keys()] };
          if (!modernHost && legacy) legacy.channel.post(hello);
          else postScope(control, hello);
        } else {
          if (message.type === "mut" && modernHost) {
            postScope(control, message);
            return;
          }
          const sender = legacy ?? legacyTransport();
          sender.channel.post(message);
          if (!legacy) sender.close();
        }
      },
      onMessage(callback) {
        receiver = callback;
        return () => {
          receiver = undefined;
        };
      },
    } satisfies ReplicationChannel,
    demand() {
      if (closed) return;
      if (hello) hello = { ...hello, keys: [...keys()] };
      if (legacy && !modernHost) {
        resetHost("");
        return;
      }
      postScope(control, { type: "demand", from: selfId, keys: [...keys()] });
    },
    close() {
      if (closed) return;
      closed = true;
      clearTimeout(fallback);
      postScope(control, { type: "leave", from: selfId });
      control.close();
      addressed.close();
      legacy?.close();
    },
  };
}

export function scopedSnapshotSource(
  channel: ReplicationChannel,
  readState: () => Record<string, unknown>,
) {
  let requested: readonly string[] | undefined;
  return {
    channel: {
      post: channel.post,
      onMessage(callback) {
        return channel.onMessage((message) => {
          if (
            message.type !== "hello" ||
            !("keys" in message) ||
            !Array.isArray(message.keys)
          ) {
            callback(message);
            return;
          }
          requested = message.keys.filter((key) =>
            REPLICATED_STORE_KEYS.includes(key),
          );
          try {
            callback(message);
          } finally {
            requested = undefined;
          }
        });
      },
    } satisfies ReplicationChannel,
    getState() {
      const state = readState();
      return requested
        ? Object.fromEntries(requested.map((key) => [key, state[key]]))
        : state;
    },
  };
}

export function panelReplicationTransport(
  name: string,
  selfId: string,
  eligible: boolean,
  keys: () => Iterable<string>,
  onDemandSnapshot?: (message: DemandSnapshot) => void,
) {
  const follower = scopedFollowerChannel(
    name,
    selfId,
    keys,
    () => replicationTransport(name, selfId),
    onDemandSnapshot,
  );
  const listeners = new Set<(message: ReplicationMessage) => void>();
  const fan = (message: ReplicationMessage) => {
    for (const listener of [...listeners]) listener(message);
  };
  let active: ReplicationChannel = follower.channel;
  let detach = follower.channel.onMessage(fan);
  let host:
    | {
        base: ReturnType<typeof replicationTransport>;
        scoped: ReturnType<typeof scopedHostChannel>;
      }
    | undefined;
  return {
    channel: {
      post: (message) => active.post(message),
      onMessage(callback) {
        listeners.add(callback);
        return () => {
          listeners.delete(callback);
        };
      },
    } satisfies ReplicationChannel,
    demand() {
      if (!host) follower.demand();
    },
    activateHost(source?: DemandSource) {
      if (!eligible || host) return;
      detach();
      follower.close();
      const base = replicationTransport(name, selfId);
      const scoped = scopedHostChannel(name, selfId, base.channel);
      host = { base, scoped };
      if (source) scoped.serveDemand(source);
      scoped.activate();
      active = scoped.channel;
      detach = scoped.channel.onMessage(fan);
    },
    close() {
      detach();
      follower.close();
      host?.scoped.close();
      host?.base.close();
    },
  };
}

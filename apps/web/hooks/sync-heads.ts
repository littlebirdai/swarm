import { api } from "@codecast/convex/convex/_generated/api";
import type { FunctionReturnType } from "convex/server";
import { syncLogScopeMetaKey } from "../store/inboxStore";
import { checkReplaySignal, withReplayTimeout } from "./inbox-replay-lane";
import { chunkIds, queryReplay } from "./sync-feed-rows";

export const MAX_SYNC_HEAD_SCOPES = 64;

export type ScopeHead = { scope_key: string; position: number; floor: number };

export type HeadsReply = FunctionReturnType<typeof api.syncLog.getHeads>;

export function readScopeHeads(
  scopes: readonly string[],
  reply: HeadsReply | null | undefined,
): {
  authState: "unknown" | "unauthenticated" | "authenticated";
  heads: ScopeHead[];
} {
  if (reply?.v !== 1) return { authState: "unknown", heads: [] };
  if (reply.a === 0) return { authState: "unauthenticated", heads: [] };
  if (
    reply.a !== 1 ||
    !Array.isArray(reply.h) ||
    reply.h.length !== scopes.length
  )
    return { authState: "unknown", heads: [] };
  const heads = reply.h.flatMap((head, i) =>
    head ? [{ scope_key: scopes[i], position: head[0], floor: head[1] }] : [],
  );
  return { authState: "authenticated", heads };
}

export function syncHeadScopes(
  userId: string | undefined,
  teams: readonly { _id?: string }[],
): string[] {
  if (!userId) return [];
  return [
    `user:${userId}`,
    ...new Set(teams.flatMap((team) => (team._id ? [`team:${team._id}`] : []))),
  ];
}

export async function pollSyncHeads(
  convex: unknown,
  signal: AbortSignal,
  store: {
    currentUser?: { _id?: string } | null;
    teams: readonly { _id?: string }[];
    syncMeta: object;
  },
  override?: readonly string[],
): Promise<{ scopes: Set<string>; heads: ScopeHead[] } | null> {
  const scopes = new Set(
    override ?? syncHeadScopes(store.currentUser?._id, store.teams),
  );
  if (!scopes.size) return null;
  if (!override) {
    const prefix = syncLogScopeMetaKey("");
    for (const key of Object.keys(store.syncMeta)) {
      if (key.startsWith(`${prefix}team:`))
        scopes.add(key.slice(prefix.length));
    }
  }
  const heads: ScopeHead[] = [];
  for (const requested of chunkIds([...scopes], MAX_SYNC_HEAD_SCOPES)) {
    const reply = await withReplayTimeout(signal, (requestSignal) =>
      queryReplay(
        convex,
        api.syncLog.getHeads,
        { scopes: requested },
        requestSignal,
      ),
    );
    checkReplaySignal(signal);
    const decoded = readScopeHeads(requested, reply);
    if (decoded.authState !== "authenticated") return null;
    heads.push(...decoded.heads);
  }
  return { scopes, heads };
}

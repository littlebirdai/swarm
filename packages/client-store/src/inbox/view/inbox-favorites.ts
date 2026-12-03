import type { InboxSession } from "../../inbox-store";
import {
  type ProjectFilterTerm,
  passesFilterTerms,
} from "../utils/manual-ordering";
import { projectAxisKeys } from "./inbox-chips";
import { groupSessionsForLabelView } from "./inbox-grouping";

function synthesizeFavoriteRow(fav: any): InboxSession {
  return {
    _id: fav._id,
    session_id: fav.session_id ?? "",
    title: fav.title,
    updated_at: fav.updated_at ?? 0,
    message_count: fav.message_count ?? 0,
    agent_type: fav.agent_type ?? "claude_code",
    is_favorite: true,
    is_idle: true,
    has_pending: false,
  } as InboxSession;
}

export function resolveFavorite(
  rows: readonly ({ is_favorite?: boolean } | undefined)[],
  inList: () => boolean,
): boolean {
  for (const row of rows)
    if (typeof row?.is_favorite === "boolean") return row.is_favorite;
  return inList();
}

export function isFavoriteInStore(
  state: {
    conversations: Record<string, any>;
    sessions: Record<string, any>;
    favorites?: any[];
  },
  id: string,
): boolean {
  return resolveFavorite([state.sessions[id], state.conversations[id]], () =>
    (state.favorites ?? []).some((f) => f?._id === id),
  );
}

export function withFavoriteMembership(
  list: any[],
  id: string,
  on: boolean,
  entry: any,
): any[] {
  const idx = list.findIndex((f) => f?._id === id);
  if (on === (idx !== -1)) return list;
  return on
    ? [...list, { ...entry, _id: id }]
    : list.filter((_, i) => i !== idx);
}

export function reconcileFavoritesWithLocks(list: any[], state: any): any[] {
  let out = list;
  for (const [key, lock] of Object.entries(state.pending ?? {}) as [
    string,
    any,
  ][]) {
    if (
      lock?.type !== "field" ||
      !key.startsWith("conversations:") ||
      !key.endsWith(":is_favorite")
    )
      continue;
    const id = key.slice("conversations:".length, -":is_favorite".length);
    out = withFavoriteMembership(
      out,
      id,
      !!lock.value,
      state.conversations?.[id],
    );
  }
  return out;
}

export function selectFavoriteSessions(
  sessions: Record<string, InboxSession>,
  projectFilters?: readonly ProjectFilterTerm[],
  favoritesList?: any[],
  projectOf?: (sessionId: string) => string | null,
): InboxSession[] {
  const matchesProject = (s: InboxSession) =>
    passesFilterTerms(projectFilters, projectAxisKeys(s, projectOf));
  const out: InboxSession[] = [];
  const seen = new Set<string>();
  for (const fav of favoritesList ?? []) {
    const id = fav?._id;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const sess = sessions[id] ?? synthesizeFavoriteRow(fav);
    if (matchesProject(sess)) out.push(sess);
  }

  for (const sess of Object.values(sessions)) {
    if (!sess.is_favorite || seen.has(sess._id)) continue;
    seen.add(sess._id);
    if (matchesProject(sess)) out.push(sess);
  }
  return out;
}

export function favoritesVisualOrder(
  sessions: Record<string, InboxSession>,
  projectFilters?: readonly ProjectFilterTerm[],
  favoritesList?: any[],
  projectOf?: (sessionId: string) => string | null,
): InboxSession[] {
  const favs = selectFavoriteSessions(
    sessions,
    projectFilters,
    favoritesList,
    projectOf,
  );
  const pinned = favs
    .filter((s) => s.is_pinned)
    .sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0));
  const rest = favs.filter((s) => !s.is_pinned);
  const { projectGroups } = groupSessionsForLabelView(rest, {}, {});
  return [...pinned, ...projectGroups.flatMap((g) => g.items)];
}

import {
  activeConnectionIds,
  digestStrings,
  resolveIdentity,
  type RelayViewerSessionState,
} from "./relay-viewer-presence-slice";

export type RelayDocCursorRow = {
  user_id: string;
  user_name: string;
  user_color: string;
  cursor_pos?: number;
  anchor_pos?: number;
};

export function relayDocCursorRows(
  entry: RelayViewerSessionState | undefined,
  roster: readonly any[],
): RelayDocCursorRow[] {
  if (!entry || entry.status !== "ready") return [];
  const out: RelayDocCursorRow[] = [];
  for (const userId of activeConnectionIds(entry)) {
    const identity = resolveIdentity(userId, entry, roster);
    if (!identity) continue;
    const cursor = Object.values(entry.connections[userId] ?? {}).find(
      (conn) => conn.active && conn.draftCursor,
    )?.draftCursor;
    out.push({
      user_id: identity.user_id,
      user_name: identity.user_name,
      user_color: identity.user_color,
      cursor_pos: cursor?.head,
      anchor_pos: cursor?.anchor,
    });
  }
  return out;
}

export function relayDocCursorRowsSig(
  entry: RelayViewerSessionState | undefined,
  roster: readonly any[],
): string {
  if (!entry) return "";
  if (entry.status !== "ready") return entry.status;
  const parts = relayDocCursorRows(entry, roster).map(
    (row) =>
      `${row.user_id}:${row.user_name}:${row.cursor_pos ?? ""}:${row.anchor_pos ?? ""}`,
  );
  return `${entry.status}:${parts.length}:${digestStrings(parts)}`;
}

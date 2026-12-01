import { derivedHomeScope } from "@codecast/convex/convex/lib/home-scope.derivation";

export type ScopeCollection =
  | "projects"
  | "tasks"
  | "docs"
  | "plans"
  | "sessions"
  | "chatMessages"
  | "chatReactions"
  | "chatAuthors"
  | "chatThreadSummaries";

export type ScopeRow = { _id: string } & Record<string, unknown>;

export type ScopeRowChange = {
  collection: ScopeCollection;
  id: string;
  row: ScopeRow | null;
};

export const scopeCollections: readonly ScopeCollection[] = [
  "projects",
  "tasks",
  "docs",
  "plans",
  "sessions",
  "chatMessages",
  "chatReactions",
  "chatAuthors",
  "chatThreadSummaries",
];

const snapshotCollections: Record<string, ScopeCollection> = {
  projects: "projects",
  tasks: "tasks",
  assigned_tasks: "tasks",
  docs: "docs",
  plans: "plans",
  conversations: "sessions",
  session_owners: "sessions",
  chat_timeline: "chatMessages",
};

const logCollections: Record<string, ScopeCollection> = {
  ...snapshotCollections,
  chat_messages: "chatMessages",
  chat_reactions: "chatReactions",
};

export type ScopeChatExtra = {
  reactions: ScopeRow[];
  authors: ScopeRow[];
  threads: ({ root_id: string } & Record<string, unknown>)[];
};

export type ScopeSnapshotPage = {
  table: string;
  rows: ScopeRow[];
  extra?: ScopeChatExtra;
};

export type ScopeLogAction = {
  position?: number;
  entity_type: string;
  entity_id: string;
  op: string;
  patch?: Record<string, unknown>;
  unset?: string[];
  full?: boolean;
  partial?: boolean;
  parent_id?: string;
};

export type ScopeSeenRow = { change: ScopeRowChange; requestStartSeq: number };
export type ScopeSeen = Map<string, ScopeSeenRow>;
export type ScopeSeenAction = {
  action: ScopeLogAction;
  requestStartSeq: number;
};
export type HeldScopeRows = {
  conversations?: Record<string, ScopeRow>;
  messages?: Record<string, unknown>;
} & Partial<Record<ScopeCollection, Record<string, ScopeRow>>>;

export function scopeRowsByCollection<Row extends { collection: string }>(
  rows: Iterable<Row>,
): Map<Row["collection"], Row[]> {
  const groups = new Map<Row["collection"], Row[]>();
  for (const row of rows) {
    const group = groups.get(row.collection);
    if (group) group.push(row);
    else groups.set(row.collection, [row]);
  }
  return groups;
}

export function scopeRowKey(change: {
  collection: string;
  id: string;
}): string {
  return `${change.collection}:${change.id}`;
}

function toChanges(
  collection: ScopeCollection,
  rows: ScopeRow[],
): ScopeRowChange[] {
  return rows.map((row) => ({ collection, row, id: row._id }));
}

export function readSnapshotPage(
  pages: readonly ScopeSnapshotPage[],
): ScopeRowChange[] {
  return pages.flatMap(({ table, rows, extra }) => {
    const collection = snapshotCollections[table];
    if (!collection)
      throw new Error(`Unexpected scope snapshot table ${table}`);
    const changes = toChanges(collection, rows);
    if (extra)
      changes.push(
        ...toChanges("chatReactions", extra.reactions),
        ...toChanges("chatAuthors", extra.authors),
        ...toChanges(
          "chatThreadSummaries",
          extra.threads.map((row) => ({ ...row, _id: row.root_id })),
        ),
      );
    return changes;
  });
}

export function scopesForEntity(
  collection: ScopeCollection,
  row: ScopeRow,
  viewerId: string,
  parent?: ScopeRow,
): string[] {
  const scopes = new Set<string>();
  if (collection === "chatAuthors") return [];
  if (
    collection === "chatMessages" ||
    collection === "chatReactions" ||
    collection === "chatThreadSummaries"
  ) {
    const channel = row.channel_id ?? parent?.channel_id;
    if (typeof channel === "string") scopes.add(`channel:${channel}`);
    return [...scopes];
  }
  if (typeof row.user_id === "string") scopes.add(`user:${row.user_id}`);
  if (collection === "sessions") {
    if (viewerId && row.owned_by_me) scopes.add(`user:${viewerId}`);
    return [...scopes];
  }
  if (
    collection === "tasks" &&
    typeof row.assignee === "string" &&
    !row.assignee.startsWith("agent:") &&
    row.assignee.length > 0
  )
    scopes.add(`user:${row.assignee.replace(/^user:/, "")}`);
  const home = row.home_scope ?? derivedHomeScope(row);
  if (typeof home === "string") scopes.add(home);
  return [...scopes];
}

export function rowScopes(
  change: ScopeRowChange,
  held: HeldScopeRows,
  viewer: string,
) {
  const row = change.row;
  if (!row) return [];
  return scopesForEntity(
    change.collection,
    row,
    viewer,
    typeof row.message_id === "string"
      ? held.chatMessages?.[row.message_id]
      : change.collection === "chatThreadSummaries"
        ? held.chatMessages?.[change.id]
        : undefined,
  );
}

function windowIncludes(change: ScopeRowChange, windowFloor: number | null) {
  const row = change.row;
  if (!row) return false;
  if (change.collection === "sessions")
    return (
      windowFloor === null ||
      Math.max(
        ...[
          row.updated_at,
          row._creationTime,
          row.inbox_stashed_at,
          row.inbox_dismissed_at,
        ].map((stamp) => (typeof stamp === "number" ? stamp : 0)),
      ) >= windowFloor
    );
  if (change.collection === "chatMessages") {
    const timeline =
      row.timeline ?? (!row.thread_root_id || row.broadcast === true);
    return (
      Boolean(timeline) &&
      (windowFloor === null || Number(row.created_at) >= windowFloor)
    );
  }
  return !["chatReactions", "chatAuthors", "chatThreadSummaries"].includes(
    change.collection,
  );
}

export function missingScopeRows(
  scope: string,
  held: HeldScopeRows,
  viewer: string,
  seen: ReadonlyMap<string, unknown>,
  windowFloor: number | null,
): ScopeRowChange[] {
  const missing: ScopeRowChange[] = [];
  for (const collection of scopeCollections) {
    for (const row of Object.values(held[collection] ?? {})) {
      const change = { collection, id: row._id, row };
      if (seen.has(scopeRowKey(change)) || !windowIncludes(change, windowFloor))
        continue;
      if (rowScopes(change, held, viewer).includes(scope)) missing.push(change);
    }
  }
  return missing;
}

export function scopeLogIdentity(
  action: ScopeLogAction,
): ScopeRowChange | null {
  if (
    action.entity_type === "session_owner" &&
    action.op === "scope_removed" &&
    action.entity_id.startsWith("session-owner:")
  ) {
    return {
      collection: "sessions",
      id: action.entity_id.slice("session-owner:".length),
      row: null,
    };
  }
  const collection = logCollections[action.entity_type];
  return collection ? { collection, id: action.entity_id, row: null } : null;
}

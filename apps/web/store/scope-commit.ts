import type { ScopeCollection, ScopeRow } from "./scope-replay-rows";

export type ScopeTombstone = {
  denyUntil: number | null;
  teamId: string | null;
};

export type ScopeDeferral = {
  collection: string;
  id: string;
  scope: string;
  reason: "evicted" | "pruned";
};

export type ScopeCursor = {
  position: number;
  v: number;
  generationId?: string;
};

export type ScopeRecords = {
  cursors: Record<string, ScopeCursor>;
  tombstones: Record<string, ScopeTombstone>;
  deferred: Record<string, ScopeDeferral>;
};

export const scopeCursorPrefix = "synclog:v1:";
export const legacyTeamCursorPrefix = scopeCursorPrefix + "team:";
export const scopeTombstoneKey = "scopeTombstones";
export const scopeDeferralsKey = "scopeDeferredRemovals";

export type ScopedCommitRow = {
  collection: ScopeCollection | "docDetails" | "taskComments" | "conversations";
  id: string;
  row: ScopeRow | null;
  parent?: { collection: string; id: string };
};

export type ScopeDiskCommit = {
  scope: string;
  mode: "page" | "delta" | "settle" | "evicted" | "revoked" | "metadata";
  cursor?: ScopeCursor | null;
  tombstone?: ScopeTombstone | null;
  rows: ScopedCommitRow[];
  claims?: { viewer: string; subscribed: string[] };
  deferrals?: Record<string, ScopeDeferral | null>;
};

export class ScopeCommitFailure extends Error {
  constructor(readonly reason: "fence" | "delta_refused" | "storage") {
    super(`Scope commit failed: ${reason}`);
  }
}

export function ensureScopeFence(current: () => boolean) {
  if (!current()) throw new ScopeCommitFailure("fence");
}

export function mergeScopeRecords<Value>(
  stored: Record<string, Value> | undefined,
  changes: Record<string, Value | null>,
) {
  const next = { ...stored };
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return next;
}

export function splitProtectedRemovals(
  commit: ScopeDiskCommit,
  protectedRows: ReadonlySet<string>,
): {
  rows: ScopedCommitRow[];
  deferrals: Record<string, ScopeDeferral | null>;
} {
  const rows: ScopedCommitRow[] = [];
  const deferrals = { ...commit.deferrals };
  for (const row of commit.rows) {
    const key = `${row.collection}:${row.id}`;
    const parent = row.parent && `${row.parent.collection}:${row.parent.id}`;
    if (
      !row.row &&
      commit.mode !== "revoked" &&
      (protectedRows.has(key) ||
        (parent !== undefined && protectedRows.has(parent)))
    ) {
      deferrals[key] = {
        collection: row.collection,
        id: row.id,
        scope: commit.scope,
        reason: commit.mode === "evicted" ? "evicted" : "pruned",
      };
    } else {
      rows.push(row);
      if (!Object.hasOwn(deferrals, key)) deferrals[key] = null;
    }
  }
  return { rows, deferrals };
}

export function decodeScopeRecords(
  values: Iterable<{ key: string; value: unknown }>,
  generationId?: string,
): ScopeRecords {
  const records: ScopeRecords = { cursors: {}, tombstones: {}, deferred: {} };
  for (const { key, value } of values) {
    if (!value || typeof value !== "object") continue;
    if (key === scopeTombstoneKey)
      records.tombstones = value as ScopeRecords["tombstones"];
    else if (key === scopeDeferralsKey)
      records.deferred = value as ScopeRecords["deferred"];
    else if (
      key.startsWith(scopeCursorPrefix) &&
      !key.startsWith(legacyTeamCursorPrefix)
    ) {
      const cursor = value as Partial<ScopeCursor>;
      if (
        typeof cursor.position === "number" &&
        typeof cursor.v === "number" &&
        cursor.generationId === generationId
      )
        records.cursors[key.slice(scopeCursorPrefix.length)] =
          cursor as ScopeCursor;
    }
  }
  return records;
}

export type ScopeCommitResult = ReturnType<typeof splitProtectedRemovals> & {
  removed?: ScopedCommitRow[];
  afterApply?(): Promise<ScopeCommitResult | undefined>;
};

export type ScopeCommitContext = {
  current(): boolean;
  canPersist(): boolean;
  readProtection(): ReadonlySet<string>;
  write(
    input: ScopeDiskCommit,
    fence: () => boolean,
  ): Promise<ScopeCommitResult>;
  applyRecheck?(result: ScopeCommitResult): void;
  apply(result: ScopeCommitResult): void;
  refreshDeferrals?(keys: readonly string[]): void;
  holdTee?(): () => void;
};

export function createScopeCommitQueue() {
  let tail: Promise<unknown> = Promise.resolve();

  return function commit(input: ScopeDiskCommit, context: ScopeCommitContext) {
    const run = tail.then(async () => {
      ensureScopeFence(context.current);
      const persisted = context.canPersist();
      const release = persisted ? context.holdTee?.() : undefined;
      try {
        const result: ScopeCommitResult = persisted
          ? await context.write(
              input,
              () => context.current() && context.canPersist(),
            )
          : splitProtectedRemovals(input, context.readProtection());
        ensureScopeFence(context.current);
        if (persisted && !context.canPersist())
          throw new ScopeCommitFailure("fence");
        context.apply(result);
        const rechecked = result.afterApply
          ? await result.afterApply()
          : undefined;
        if (rechecked) context.applyRecheck?.(rechecked);
        const protectedRows = context.readProtection();
        const released = Object.entries({
          ...result.deferrals,
          ...rechecked?.deferrals,
        })
          .filter(([key, value]) => value !== null && !protectedRows.has(key))
          .map(([key]) => key);
        if (released.length > 0) context.refreshDeferrals?.(released);
        return result;
      } finally {
        release?.();
      }
    });
    tail = run.catch(() => {});
    return run;
  };
}

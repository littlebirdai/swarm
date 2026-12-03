export type SqlValue = string | number | null;

export type SqliteStatement<Row> = {
  get(...params: SqlValue[]): Row | null;
  all(...params: SqlValue[]): Row[];
  run(...params: SqlValue[]): unknown;
  finalize?(): void;
};

export type SqliteDriver = {
  exec(sql: string): unknown;
  prepare<Row>(sql: string): SqliteStatement<Row>;
  transaction<Result>(body: () => Result): () => Result;
};

export type AfterCommit = (callback: () => void) => void;

const activeCommits = new WeakMap<SqliteDriver, Array<() => void>>();

export function transactAfterCommit<Result>(
  db: SqliteDriver,
  body: (afterCommit: AfterCommit) => Result,
): Result {
  const outer = activeCommits.get(db);
  const committed: Array<() => void> = [];
  if (outer) {
    const result = db.transaction(() =>
      body((callback) => committed.push(callback)),
    )();
    outer.push(...committed);
    return result;
  }
  activeCommits.set(db, committed);
  let result: Result;
  try {
    result = db.transaction(() =>
      body((callback) => committed.push(callback)),
    )();
  } finally {
    activeCommits.delete(db);
  }
  for (const callback of committed) callback();
  return result;
}

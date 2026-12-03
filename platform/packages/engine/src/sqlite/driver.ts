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

export function transactAfterCommit<Result>(
  db: SqliteDriver,
  body: (afterCommit: AfterCommit) => Result,
): Result {
  const committed: Array<() => void> = [];
  const result = db.transaction(() =>
    body((callback) => committed.push(callback)),
  )();
  for (const callback of committed) callback();
  return result;
}

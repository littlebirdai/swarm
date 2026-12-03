import { wireBytes } from "./convex-wire.bytes";
import type { QueryCtx } from "../_generated/server";

export const SNAPSHOT_MAX_BYTES = 512 * 1024;
const MAX_LOADED_BYTES = 8 * 1024 * 1024;
const MAX_SCANNED = 1000;
export class SnapshotScanLimit extends Error {}

export function snapshotScanBudget(ctx: QueryCtx) {
  let scanned = 0;
  let bytes = 0;
  let hitLimit = false;
  let hits = 0;
  const docs = new Map<string, Promise<unknown>>();
  function charge(row: unknown) {
    if (!row) return row;
    const size = wireBytes(row);
    if (scanned >= MAX_SCANNED || bytes + size > MAX_LOADED_BYTES) {
      hitLimit = true;
      hits++;
      throw new SnapshotScanLimit();
    }
    scanned++;
    bytes += size;
    return row;
  }
  function meterQuery(query: any): any {
    async function* rows() {
      for await (const row of query) yield charge(row);
    }
    async function take(n: number) {
      const result: unknown[] = [];
      if (n === 0) return result;
      for await (const row of rows()) {
        result.push(row);
        if (result.length === n) break;
      }
      return result;
    }
    return {
      [Symbol.asyncIterator]: rows,
      withIndex: (...args: any[]) => meterQuery(query.withIndex(...args)),
      order: (...args: any[]) => meterQuery(query.order(...args)),
      filter: (...args: any[]) => meterQuery(query.filter(...args)),
      collect: () => take(Infinity),
      take,
      first: async () => (await take(1))[0] ?? null,
      unique: async () => {
        const result = await take(2);
        if (result.length > 1)
          throw new Error("Expected a unique snapshot row");
        return result[0] ?? null;
      },
    };
  }
  const measured = {
    ...ctx,
    db: {
      ...ctx.db,
      get: (...args: [string] | [string, string]) => {
        const id = args[args.length - 1];
        let pending = docs.get(id);
        if (!pending) {
          pending = (ctx.db.get as (...args: string[]) => Promise<unknown>)(
            ...args,
          ).then(charge);
          docs.set(id, pending);
        }
        return pending;
      },
      query: (table: any) => meterQuery(ctx.db.query(table)),
    },
  } as QueryCtx;
  return {
    ctx: measured,
    charge,
    empty: () => scanned === 0,
    exhausted: () => hitLimit,
    hits: () => hits,
  };
}

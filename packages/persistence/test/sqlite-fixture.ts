import { Database } from "bun:sqlite";
import type { SqliteDriver } from "@platform/engine/sqlite";
import type { CollectionRules } from "../src/sqlite/collections";
import { openSchema } from "../src/sqlite/schema";

export function openCache(version = 1): SqliteDriver {
  const db: SqliteDriver = new Database(":memory:");
  openSchema(db, false, version);
  return db;
}

export const CONVEX_ID = "j57abcdefghijklmnopqrstuvwxyz012";

export function convexId(n: number): string {
  return CONVEX_ID.slice(0, -String(n).length) + String(n);
}

export function testRules(
  overrides: Partial<CollectionRules> = {},
): CollectionRules {
  return {
    collectionKeys: new Set(["tasks", "sessions", "docDetails", "removedRows"]),
    metaKeys: new Set(["syncMeta", "liveInboxIdList", "pending", "theme"]),
    retention: {},
    rowValidator: () => undefined,
    rowHydrator: () => undefined,
    isDetailPinned: () => false,
    ...overrides,
  };
}

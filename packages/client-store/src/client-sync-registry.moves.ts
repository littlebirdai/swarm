import type { ClientSyncRegistryEntry } from "./client-sync-registry";

export const MOVE_SYNC_COLLECTIONS = {
  migrationCandidates: {
    persistence: { kind: "meta", key: "migrationCandidates" },
    hydration: { phase: "deferred", merge: "fill" },
    sync: { kind: "list" },
    feeds: ["sessionMigrations.candidates"],
  },
  migrationBatches: {
    persistence: { kind: "meta", key: "migrationBatches" },
    hydration: { phase: "deferred", merge: "fill" },
    sync: { kind: "list", rowKey: "batch_id" },
    localFirst: true,
    unprotectedFields: ["rows", "queued", "cancelled", "state"],
    feeds: ["sessionMigrations.listBatches"],
  },
  watchAdoptOptions: {
    sync: {
      isDelta: true,
      deepFields: ["state", "canInjectRemoteInput", "offeredOwnedAgents"],
    },
    feeds: ["sessionAdopt.getAdoptState"],
  },
  forcedMoveOptions: {
    sync: { isDelta: true, deepFields: ["destinations"] },
    feeds: ["edgeRunLease.forcedMoveOptions"],
  },
} satisfies Record<string, ClientSyncRegistryEntry>;

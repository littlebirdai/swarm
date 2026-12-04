// The vault markdown indexing parser moved to @swarm/vault when the
// daemon's Convex mirror needed the same note metadata the index worker builds.
// This re-export keeps every existing `lib/vault/parseNote` import working; the
// implementation (and its doc comment explaining why it isn't remark) lives at
// packages/vault/src/parseNote.ts.
export * from "@swarm/vault";

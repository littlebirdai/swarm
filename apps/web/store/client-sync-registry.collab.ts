import type { ClientSyncRegistryEntry } from "./clientSyncRegistry";

export const COLLAB_SYNC_COLLECTIONS = {
  participantAccess: {
    localFirst: true,
    sync: { isDelta: true },
    feeds: ["participants.mine"],
  },
  participantRequests: {
    localFirst: true,
    sync: { isDelta: true },
    feeds: ["participants.requests"],
  },
  fencedSteerClaims: {
    localFirst: true,
    sync: {
      isDelta: true,
      deepFields: ["holder", "turn", "queue"],
      ignoreFields: ["fresh_for_ms"],
    },
    feeds: ["collab.steerClaimState"],
  },
  relayTokenDeltas: {
    sync: {},
  },
} satisfies Record<string, ClientSyncRegistryEntry>;

export const replication = {
  participantAccess: "local",
  participantRequests: "local",
  fencedSteerClaims: "local",
  relayTokenDeltas: "local",
} as const;

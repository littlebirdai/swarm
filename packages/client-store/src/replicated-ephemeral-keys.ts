export const REPLICATED_EPHEMERAL_KEYS = [
  "sessionsProjection",
  "scopeMachine",
  "opsRailBadge",
] as const;

export function isReplicatedEphemeralKey(key: string): boolean {
  return (REPLICATED_EPHEMERAL_KEYS as readonly string[]).includes(key);
}

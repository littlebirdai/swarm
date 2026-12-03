export const BIOMETRIC_GRACE_MS = 60_000;

export function shouldLockOnReturn(opts: {
  enabled: boolean;
  backgroundedAt: number | null;
  now: number;
  graceMs?: number;
}): boolean {
  if (!opts.enabled || opts.backgroundedAt === null) return false;
  return opts.now - opts.backgroundedAt >= (opts.graceMs ?? BIOMETRIC_GRACE_MS);
}

export type UnlockVerdict = "unlock" | "bypass" | "stay";

const NOTHING_TO_CHECK = new Set(["not_enrolled", "not_available", "passcode_not_set"]);

export function unlockVerdict(result: { success: boolean; error?: string }): UnlockVerdict {
  if (result.success) return "unlock";
  return result.error && NOTHING_TO_CHECK.has(result.error) ? "bypass" : "stay";
}

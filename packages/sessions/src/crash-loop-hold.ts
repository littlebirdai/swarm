export interface CrashLoopLimits {
  windowMs: number;
  threshold: number;
  backoffMs: readonly number[];
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export const CRASH_LOOP_DEFAULTS: CrashLoopLimits = {
  windowMs: 10 * MINUTE,
  threshold: 6,
  backoffMs: [30 * MINUTE, 2 * HOUR, 8 * HOUR],
};

export interface StartHold {
  failures: number[];
  level: number;
  held_until?: number;
  stopped?: boolean;
  reason?: string;
  recheck_at?: number;
  needs_input_at?: number;
}

export type StartGate =
  | { admit: true }
  | { admit: false; until: number | null; reason: string; level: number };

export function startGate(
  hold: StartHold | null | undefined,
  now: number,
): StartGate {
  if (!hold) return { admit: true };
  const reason = hold.reason ?? "repeated quick start failures";
  if (hold.stopped)
    return { admit: false, until: null, reason, level: hold.level };
  if (hold.held_until !== undefined && now < hold.held_until)
    return { admit: false, until: hold.held_until, reason, level: hold.level };
  return { admit: true };
}

export interface QuickFailureResult {
  hold: StartHold;
  held: boolean;
}

export function recordQuickFailure(
  hold: StartHold | null | undefined,
  at: number,
  reason: string,
  limits: CrashLoopLimits = CRASH_LOOP_DEFAULTS,
): QuickFailureResult {
  const prior: StartHold = hold ?? { failures: [], level: 0 };
  if (!startGate(prior, at).admit) return { hold: prior, held: false };
  const failures = [
    ...prior.failures.filter((t) => Math.abs(at - t) <= limits.windowMs),
    at,
  ]
    .sort((a, b) => a - b)
    .slice(-limits.threshold);
  const onProbation = prior.level > 0;
  if (!onProbation && failures.length < limits.threshold)
    return { hold: { ...prior, failures, reason }, held: false };
  const level = prior.level + 1;
  const backoff = limits.backoffMs[level - 1];
  const next: StartHold = {
    failures: [],
    level,
    reason,
    ...(backoff === undefined
      ? { stopped: true }
      : { held_until: at + backoff }),
  };
  return { hold: next, held: true };
}

export function holdRecheckAt(
  hold: StartHold | null | undefined,
): number | null {
  if (!hold || hold.stopped || hold.held_until === undefined) return null;
  if (hold.recheck_at === hold.held_until) return null;
  return hold.held_until;
}

export function startHoldText(
  gate: Extract<StartGate, { admit: false }>,
): string {
  const until =
    gate.until === null
      ? "Automatic retry stopped. Resume the session to try again."
      : `Next automatic start after ${new Date(gate.until).toISOString()}.`;
  return `Start held after repeated quick start failures (hold ${gate.level}): ${gate.reason}. ${until}`;
}

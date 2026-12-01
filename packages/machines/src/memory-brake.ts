export type BrakePressure = "normal" | "elevated" | "critical" | "unknown";

export interface MemoryBrakeSample {
  at: number;
  pressure: BrakePressure;
  swapUsedBytes?: number;
  swapInBytes?: number;
}

export interface MemoryBrakeLimits {
  windowMs: number;
  holdAtPressure: "elevated" | "critical";
  swapInBytes: number;
  swapGrowthBytes: number;
  maxHoldMs: number;
  staleMs: number;
  maxFutureSkewMs: number;
}

export const MEMORY_BRAKE_DEFAULTS: MemoryBrakeLimits = {
  windowMs: 3 * 60_000,
  holdAtPressure: "critical",
  swapInBytes: 256 * 1024 ** 2,
  swapGrowthBytes: 1024 ** 3,
  maxHoldMs: 10 * 60_000,
  staleMs: 2 * 60_000,
  maxFutureSkewMs: 5 * 60_000,
};

export interface MemoryWindow {
  worstPressure: BrakePressure;
  swapInBytes: number;
  swapGrowthBytes: number;
  samples: number;
}

export interface StartRequest {
  urgent: boolean;
  activeRuns: number;
  heldSince?: number;
}

export type StartAdmission = "clear" | "urgent" | "first-run" | "max-hold";

export type StartDecision =
  | { admit: true; via: StartAdmission; reason: string | null }
  | { admit: false; reason: string; heldSince: number; releaseAt: number };

const PRESSURE_RANK: Record<BrakePressure, number> = {
  unknown: 0,
  normal: 0,
  elevated: 1,
  critical: 2,
};

export function worstMemoryWindow(
  samples: readonly MemoryBrakeSample[],
  now: number,
  limits: MemoryBrakeLimits = MEMORY_BRAKE_DEFAULTS,
): MemoryWindow {
  const ordered = samples
    .filter(
      (s) =>
        s.at - now <= limits.maxFutureSkewMs && now - s.at <= limits.windowMs,
    )
    .sort((a, b) => a.at - b.at);
  const newest = ordered[ordered.length - 1];
  if (!newest || now - newest.at > limits.staleMs)
    return {
      worstPressure: "unknown",
      swapInBytes: 0,
      swapGrowthBytes: 0,
      samples: 0,
    };
  let worstPressure: BrakePressure = "unknown";
  let swapInBytes = 0;
  let swapGrowthBytes = 0;
  let lowestSwap: number | undefined;
  let previousSwapIn: number | undefined;
  for (const sample of ordered) {
    if (
      PRESSURE_RANK[sample.pressure] > PRESSURE_RANK[worstPressure] ||
      (worstPressure === "unknown" && sample.pressure === "normal")
    )
      worstPressure = sample.pressure;
    const swapIn = sample.swapInBytes;
    if (swapIn !== undefined && Number.isFinite(swapIn)) {
      if (previousSwapIn !== undefined && swapIn > previousSwapIn)
        swapInBytes += swapIn - previousSwapIn;
      previousSwapIn = swapIn;
    }
    const used = sample.swapUsedBytes;
    if (used !== undefined && Number.isFinite(used)) {
      if (lowestSwap !== undefined)
        swapGrowthBytes = Math.max(swapGrowthBytes, used - lowestSwap);
      lowestSwap = lowestSwap === undefined ? used : Math.min(lowestSwap, used);
    }
  }
  return {
    worstPressure,
    swapInBytes,
    swapGrowthBytes,
    samples: ordered.length,
  };
}

function mib(bytes: number): string {
  return `${Math.round(bytes / 1024 ** 2)} MiB`;
}

export function memoryBrakeReason(
  window: MemoryWindow,
  limits: MemoryBrakeLimits = MEMORY_BRAKE_DEFAULTS,
): string | null {
  const minutes = Math.round(limits.windowMs / 60_000);
  if (
    PRESSURE_RANK[window.worstPressure] >= PRESSURE_RANK[limits.holdAtPressure]
  )
    return `memory pressure reached ${window.worstPressure} in the last ${minutes} minutes`;
  if (window.swapInBytes >= limits.swapInBytes)
    return `the machine swapped in ${mib(window.swapInBytes)} in the last ${minutes} minutes`;
  if (window.swapGrowthBytes >= limits.swapGrowthBytes)
    return `swap grew by ${mib(window.swapGrowthBytes)} in the last ${minutes} minutes`;
  return null;
}

export function decideStart(
  samples: readonly MemoryBrakeSample[],
  request: StartRequest,
  now: number,
  limits: MemoryBrakeLimits = MEMORY_BRAKE_DEFAULTS,
): StartDecision {
  const reason = memoryBrakeReason(
    worstMemoryWindow(samples, now, limits),
    limits,
  );
  if (request.urgent) return { admit: true, via: "urgent", reason };
  if (!reason) return { admit: true, via: "clear", reason: null };
  if (request.activeRuns < 1) return { admit: true, via: "first-run", reason };
  const heldSince = Math.min(request.heldSince ?? now, now);
  const releaseAt = heldSince + limits.maxHoldMs;
  if (now >= releaseAt) return { admit: true, via: "max-hold", reason };
  return { admit: false, reason, heldSince, releaseAt };
}

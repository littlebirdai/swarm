export type BootPhase =
  | { kind: "cold" }
  | { kind: "loading-critical"; hasSyncPaint: boolean }
  | { kind: "painted" }
  | { kind: "hydrating-deferred" };

export type BootEvent =
  | { type: "start"; hasSyncPaint: boolean }
  | { type: "critical-loaded" }
  | { type: "begin-deferred" }
  | { type: "deferred-loaded" };

export const INITIAL_BOOT_PHASE: BootPhase = { kind: "cold" };

export function canReleaseClientStateOnPaint(
  hasSyncPaint: boolean,
  paintCached: Record<string, unknown> | null,
): boolean {
  return hasSyncPaint && paintCached !== null;
}

export function filterPaintKeysForScope(
  keys: readonly string[],
  scope: ReadonlySet<string> | undefined,
): string[] {
  if (!scope) return [...keys];
  return keys.filter((key) => scope.has(key));
}

export function transitionBoot(state: BootPhase, event: BootEvent): BootPhase {
  switch (event.type) {
    case "start":
      if (state.kind !== "cold") return state;
      return { kind: "loading-critical", hasSyncPaint: event.hasSyncPaint };
    case "critical-loaded":
      if (state.kind !== "loading-critical") return state;
      return { kind: "painted" };
    case "begin-deferred":
      if (state.kind !== "painted") return state;
      return { kind: "hydrating-deferred" };
    case "deferred-loaded":
      if (state.kind !== "hydrating-deferred") return state;
      return { kind: "painted" };
  }
}

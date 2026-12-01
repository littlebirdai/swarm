import type { MemoryBrakeSample } from "@codecast/machines/memory-brake";
import type { ResourcePoint } from "@codecast/machines/systemResources";
import type { StartHoldOutcome } from "@codecast/edge-supervisor";

export function brakeSampleOf(point: ResourcePoint): MemoryBrakeSample {
  return {
    at: point.at,
    pressure: point.pressure,
    ...(point.swapUsedBytes === undefined
      ? {}
      : { swapUsedBytes: point.swapUsedBytes }),
    ...(point.swapInBytes === undefined
      ? {}
      : { swapInBytes: point.swapInBytes }),
  };
}

export function isBackgroundStart(command: {
  command: string;
  args?: string;
}): boolean {
  if (command.command !== "start_session" || !command.args) return false;
  try {
    return JSON.parse(command.args)?.start_priority === "background";
  } catch {
    return false;
  }
}

export function heldStartLine(
  conversationId: string | undefined,
  outcome: StartHoldOutcome | undefined,
): string | undefined {
  if (!outcome || outcome.via === "clear") return undefined;
  const conv = conversationId ? ` conv=${conversationId.slice(0, 12)}` : "";
  return `[BRAKE] background start${conv} admitted (${outcome.via}) after ${Math.round(outcome.heldMs / 1000)}s: ${outcome.reason ?? "no memory pressure"}`;
}

export type BackgroundStartHold = "admitted" | "cancelled";

export function createBackgroundStartHolds(deps: {
  hold: (signal: AbortSignal) => Promise<StartHoldOutcome | undefined>;
  log: (line: string) => void;
}) {
  const held = new Map<string, AbortController>();
  return {
    async hold(
      conversationId: string | undefined,
    ): Promise<BackgroundStartHold> {
      const controller = new AbortController();
      if (conversationId) {
        held.get(conversationId)?.abort();
        held.set(conversationId, controller);
      }
      try {
        const line = heldStartLine(
          conversationId,
          await deps.hold(controller.signal),
        );
        if (line) deps.log(line);
        return controller.signal.aborted ? "cancelled" : "admitted";
      } catch (error) {
        if (controller.signal.aborted) return "cancelled";
        deps.log(
          `[BRAKE] start hold failed open: ${error instanceof Error ? error.message : String(error)}`,
        );
        return "admitted";
      } finally {
        if (conversationId && held.get(conversationId) === controller)
          held.delete(conversationId);
      }
    },
    cancel(conversationId: string): boolean {
      const controller = held.get(conversationId);
      if (!controller) return false;
      controller.abort();
      held.delete(conversationId);
      return true;
    },
    heldCount: (): number => held.size,
  };
}

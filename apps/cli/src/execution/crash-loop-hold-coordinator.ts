import type { ReadyBinding } from "@codecast/agent-clients/executionBinding";
import {
  CRASH_LOOP_DEFAULTS,
  recordQuickFailure,
  startGate,
  startHoldText,
  type CrashLoopLimits,
  type StartHold,
} from "@codecast/sessions/crash-loop-hold";
import {
  ExecutionCoordinator,
  type ExecutionCoordinatorOptions,
} from "./coordinator.js";
import type {
  DeliverFencedRequest,
  DeliveryOutcome,
  EnsureBindingRequest,
} from "./types.js";
import { ExecutionCoordinatorError } from "./types.js";

export interface CrashLoopHoldCoordinatorOptions extends ExecutionCoordinatorOptions {
  crashLoopLimits?: CrashLoopLimits;
}

export class CrashLoopHoldCoordinator extends ExecutionCoordinator {
  private readonly holds = new Map<string, StartHold>();
  private readonly counted = new WeakSet<Promise<ReadyBinding>>();
  private readonly clock: () => number;
  private readonly limits: CrashLoopLimits;

  constructor(options: CrashLoopHoldCoordinatorOptions) {
    super(options);
    this.clock = options.now ?? Date.now;
    this.limits = options.crashLoopLimits ?? CRASH_LOOP_DEFAULTS;
  }

  startHold(conversationId: string): StartHold | undefined {
    return this.holds.get(conversationId);
  }

  clearStartHold(conversationId: string): void {
    this.holds.delete(conversationId);
  }

  recordStartFailure(conversationId: string, reason: string): void {
    this.holds.set(
      conversationId,
      recordQuickFailure(
        this.holds.get(conversationId),
        this.clock(),
        reason,
        this.limits,
      ).hold,
    );
  }

  noteTurnDelivered(conversationId: string): void {
    this.holds.delete(conversationId);
  }

  admitFromServer(conversationId: string): void {
    const hold = this.holds.get(conversationId);
    if (hold && !startGate(hold, this.clock()).admit)
      this.holds.delete(conversationId);
  }

  retainStartHolds(present: ReadonlySet<string>): void {
    for (const id of [...this.holds.keys()])
      if (!present.has(id)) this.holds.delete(id);
  }

  override ensureBinding(request: EnsureBindingRequest): Promise<ReadyBinding> {
    const conversationId = request.target.conversationId;
    const gate = startGate(this.holds.get(conversationId), this.clock());
    if (!gate.admit) {
      const message = startHoldText(gate);
      return Promise.reject(
        new ExecutionCoordinatorError("START_HELD", message, {
          code: "CRASH_LOOP_HOLD",
          message,
          retryable: false,
        }),
      );
    }
    const flight = super.ensureBinding(request);
    if (!this.counted.has(flight)) {
      this.counted.add(flight);
      flight.catch((error: unknown) => {
        if (isQuickStartFailure(error))
          this.recordStartFailure(conversationId, error.message);
      });
    }
    return flight;
  }

  override async deliver(
    request: DeliverFencedRequest,
  ): Promise<DeliveryOutcome> {
    const outcome = await super.deliver(request);
    if (outcome.state === "delivered")
      this.noteTurnDelivered(request.binding.target.conversationId);
    return outcome;
  }
}

export function isQuickStartFailure(
  error: unknown,
): error is ExecutionCoordinatorError {
  return (
    error instanceof ExecutionCoordinatorError &&
    (error.code === "START_AMBIGUOUS" ||
      (error.code === "START_FAILED_BEFORE_EFFECT" &&
        error.failure?.retryable === true))
  );
}

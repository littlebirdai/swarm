import {
  canInjectRemoteInput,
  deriveInitialWatchAdoptState,
  type WatchAdoptState,
} from "@codecast/sessions/watch-adopt-state";
import { PendingDeliveryHeldError } from "../pendingDeliveryAdmission.js";
import type { EnsureBindingRequest } from "./types.js";

export const observedWatchState = deriveInitialWatchAdoptState({
  hasOwnedBinding: false,
});

export class WatchOnlyInjectionRefusedError extends PendingDeliveryHeldError {
  constructor(readonly reason: string) {
    super();
    this.name = "WatchOnlyInjectionRefusedError";
    this.message = reason;
  }
}

export function assertRemoteInputAllowed(state: WatchAdoptState) {
  const decision = canInjectRemoteInput(state);
  if (!decision.allowed)
    throw new WatchOnlyInjectionRefusedError(decision.reason);
}

export type Adoption = { conversationId: string; adoptEpoch: number };
type Refusal = { ok: false; error: string };

export class WatchAdoptRunner {
  private readonly active = new Set<string>();

  constructor(
    private readonly ops: {
      claimAdopt: (
        adoption: Adoption,
      ) => Promise<{ ok: true; request: EnsureBindingRequest } | Refusal>;
      launchOwned: (
        request: EnsureBindingRequest,
      ) => Promise<{ epoch: number }>;
      completeAdopt: (
        adoption: Adoption,
        bindingEpoch: number,
      ) => Promise<unknown>;
      failAdopt: (adoption: Adoption, reason: string) => Promise<unknown>;
    },
  ) {}

  async run(adoption: Adoption): Promise<void> {
    const key = `${adoption.conversationId}:${adoption.adoptEpoch}`;
    if (this.active.has(key)) return;
    this.active.add(key);
    try {
      const claim = await this.ops.claimAdopt(adoption);
      if (!claim.ok) {
        const failures: Record<string, string> = {
          adopt_boot_changed: "Machine restarted during adoption",
          adopt_owner_changed: "Session owner changed",
          no_owned_channel: "Owned agent is unavailable",
        };
        const reason = failures[claim.error];
        if (reason) await this.ops.failAdopt(adoption, reason);
        return;
      }
      let epoch: number;
      try {
        const binding = await this.ops.launchOwned(claim.request);
        epoch = binding.epoch;
      } catch {
        await this.ops.failAdopt(adoption, "Owned session could not start");
        return;
      }
      await this.ops.completeAdopt(adoption, epoch);
    } finally {
      this.active.delete(key);
    }
  }
}

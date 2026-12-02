import type { EnsureBindingRequest } from "./types.js";

export type Adoption = { conversationId: string; adoptEpoch: number };
type Refusal = { ok: false; error: string };

export class WatchAdoptRunner {
  private readonly active = new Set<string>();
  private readonly settled = new Set<string>();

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
    if (this.active.has(key) || this.settled.has(key)) return;
    this.active.add(key);
    try {
      await this.attempt(adoption);
      this.settled.add(key);
    } finally {
      this.active.delete(key);
    }
  }

  private async attempt(adoption: Adoption): Promise<void> {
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
  }
}

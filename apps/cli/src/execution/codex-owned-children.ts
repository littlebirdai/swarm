import type { EnsureBindingRequest } from "./types.js";
import type { CodexOwnedPilot } from "./codex-owned-pilot.js";
import type { OwnedRuntimeProfile } from "./driver.js";
import type { ExecutionWorkItem } from "./work-feed-parser.js";

export const OWNED_CODEX_CHILD_SWEEP_MS = 5 * 60_000;
export const ownedChildKey = (conversationId: string, epoch: number) =>
  JSON.stringify([conversationId, epoch]);

const ENDED_BINDING_STATES = new Set(["stopped", "quarantined", "failed"]);

export function activeChildKeys(
  work: readonly ExecutionWorkItem[],
): Set<string> {
  const keys = new Set<string>();
  for (const item of work) {
    for (const work of item.bindings)
      if (!ENDED_BINDING_STATES.has(work.state) && !work.stopRequested)
        keys.add(ownedChildKey(item.conversationId, work.request.target.epoch));
    if (item.pendingIntent)
      keys.add(
        ownedChildKey(
          item.conversationId,
          item.pendingIntent.request.target.epoch,
        ),
      );
  }
  return keys;
}

export type OwnedChildFactory = (
  conversationId: string,
  epoch: number,
  profile: OwnedRuntimeProfile,
  onClose: (pilot: CodexOwnedPilot) => void,
  isCurrent: () => boolean,
) => CodexOwnedPilot;

export class CodexOwnedChildren {
  private readonly children = new Map<string, CodexOwnedPilot>();

  constructor(
    private readonly registry: ParkedPilotRegistry,
    private readonly log: (message: string) => void,
    private readonly isStopped: () => boolean,
    private readonly create: OwnedChildFactory,
  ) {}

  get(conversationId: string, epoch: number): CodexOwnedPilot | undefined {
    return this.children.get(ownedChildKey(conversationId, epoch));
  }

  values(): IterableIterator<CodexOwnedPilot> {
    return this.children.values();
  }

  acquire(
    conversationId: string,
    epoch: number,
    profile: OwnedRuntimeProfile,
  ): CodexOwnedPilot {
    const key = ownedChildKey(conversationId, epoch);
    let child = this.children.get(key);
    if (!child) {
      if (
        [...this.children.values()].some(
          (existing) => existing.conversationId === conversationId,
        )
      ) {
        throw new Error("previous run still stopping");
      }
      child = this.create(
        conversationId,
        epoch,
        profile,
        (closed) => {
          this.children.delete(key);
          void profile.close?.(conversationId, epoch);
          const { parkFailure, resumeGeneration, deliverySequence } =
            closed.parkState;
          if (parkFailure) {
            this.registry.parkFailure(
              conversationId,
              epoch,
              resumeGeneration,
              deliverySequence,
              parkFailure.retryAfterMs,
              Date.now(),
            );
          } else {
            this.registry.parkClean(
              conversationId,
              epoch,
              resumeGeneration,
              deliverySequence,
            );
          }
        },
        () => !this.isStopped() && this.children.get(key) === child,
      );
      this.children.set(key, child);
    }
    return child;
  }

  async retain(active: ReadonlySet<string>): Promise<void> {
    await Promise.all(
      [...this.children]
        .filter(([key]) => !active.has(key))
        .map(([, child]) => this.closeChild(child)),
    );
  }

  async closeConversation(conversationId: string): Promise<void> {
    await Promise.all(
      [...this.children.values()]
        .filter((child) => child.conversationId === conversationId)
        .map((child) => this.closeChild(child)),
    );
    this.registry.forgetConversation(conversationId);
  }

  async closeUnclaimed(conversationId: string, epoch: number): Promise<void> {
    const child = this.get(conversationId, epoch);
    if (child && !child.claimed) await this.closeChild(child);
  }

  async resume<T>(input: {
    request: EnsureBindingRequest;
    generation: number;
    deliverySequence: number;
    wake: (pilot: CodexOwnedPilot, singleClaim?: boolean) => T;
    acquire: () => CodexOwnedPilot | undefined;
  }): Promise<{ kind: "parked" } | { kind: "defer"; notBeforeMs: number } | T> {
    if (this.isStopped()) return { kind: "parked" };
    const { conversationId, epoch } = input.request.target;
    const existing = this.get(conversationId, epoch);
    if (existing) {
      if (!existing.closed) return input.wake(existing);
      if (
        input.generation <= existing.parkState.resumeGeneration &&
        input.deliverySequence <= existing.parkState.deliverySequence
      )
        return { kind: "parked" };
      await existing.close();
      if (this.isStopped()) return { kind: "parked" };
    }
    const decision = this.registry.wakeDecision(
      conversationId,
      epoch,
      input.generation,
      input.deliverySequence,
      Date.now(),
    );
    if (decision.kind !== "wake") return decision;
    const pilot = input.acquire();
    return pilot
      ? input.wake(pilot, decision.singleClaimAttempt)
      : { kind: "parked" };
  }

  ownsThread(threadId: string): boolean {
    return [...this.children.values()].some((pilot) =>
      pilot.ownsThread(threadId),
    );
  }

  processIds(): number[] {
    return [...this.children.values()].flatMap((pilot) =>
      pilot.getProcessIds(),
    );
  }

  private closeChild(child: CodexOwnedPilot): Promise<void> {
    return child
      .close()
      .catch((error) =>
        this.log(
          `[owned-codex] could not close ${child.conversationId}: ${String(error)}`,
        ),
      );
  }
}

export type ParkRecord = {
  conversationId: string;
  epoch: number;
  generation: number;
  deliverySequence: number;
  failures: number;
  notBeforeMs: number;
  moved?: true;
};

export type ParkWakeDecision =
  | { kind: "parked" }
  | { kind: "defer"; notBeforeMs: number }
  | { kind: "wake"; singleClaimAttempt: boolean };

export function parkBackoffMs(failures: number, retryAfterMs = 0): number {
  const exponent = Math.min(Math.max(failures - 1, 0), 16);
  const backoff = Math.min(maxParkBackoffMs, baseParkBackoffMs * 2 ** exponent);
  return Math.max(Math.max(0, retryAfterMs), backoff);
}

function parkKey(conversationId: string, epoch: number): string {
  return JSON.stringify([conversationId, epoch]);
}

export class ParkedPilotRegistry {
  private readonly parked = new Map<string, ParkRecord>();

  constructor(private readonly maxEntries = defaultMaxParkEntries) {}

  get size(): number {
    return this.parked.size;
  }

  get(conversationId: string, epoch: number): ParkRecord | undefined {
    return this.parked.get(parkKey(conversationId, epoch));
  }

  private put(key: string, record: ParkRecord): void {
    if (this.parked.has(key)) this.parked.delete(key);
    while (this.parked.size >= this.maxEntries) {
      const oldest = this.parked.keys().next().value;
      if (oldest === undefined) break;
      this.parked.delete(oldest);
    }
    this.parked.set(key, record);
  }

  parkClean(
    conversationId: string,
    epoch: number,
    generation: number,
    deliverySequence: number,
  ): void {
    const key = parkKey(conversationId, epoch);
    const existing = this.parked.get(key);
    this.put(key, {
      conversationId,
      epoch,
      generation: Math.max(existing?.generation ?? 0, generation),
      deliverySequence: Math.max(
        existing?.deliverySequence ?? 0,
        deliverySequence,
      ),
      failures: 0,
      notBeforeMs: 0,
      ...(existing?.moved && { moved: true }),
    });
  }

  markMoved(conversationId: string, epoch: number): void {
    const key = parkKey(conversationId, epoch);
    const existing = this.parked.get(key);
    this.put(key, {
      conversationId,
      epoch,
      generation: existing?.generation ?? 0,
      deliverySequence: existing?.deliverySequence ?? 0,
      failures: 0,
      notBeforeMs: 0,
      moved: true,
    });
  }

  parkFailure(
    conversationId: string,
    epoch: number,
    generation: number,
    deliverySequence: number,
    retryAfterMs: number | undefined,
    now: number,
  ): ParkRecord {
    const key = parkKey(conversationId, epoch);
    const existing = this.parked.get(key);
    const sameGeneration =
      existing !== undefined && generation <= existing.generation;
    const failures = (sameGeneration ? existing.failures : 0) + 1;
    const record: ParkRecord = {
      conversationId,
      epoch,
      generation: Math.max(existing?.generation ?? 0, generation),
      deliverySequence: Math.max(
        existing?.deliverySequence ?? 0,
        deliverySequence,
      ),
      failures,
      notBeforeMs: now + parkBackoffMs(failures, retryAfterMs),
      ...(existing?.moved && { moved: true }),
    };
    this.put(key, record);
    return record;
  }

  clear(conversationId: string, epoch: number): void {
    this.parked.delete(parkKey(conversationId, epoch));
  }

  forgetConversation(conversationId: string): void {
    for (const [key, record] of this.parked) {
      if (record.conversationId === conversationId) this.parked.delete(key);
    }
  }

  pruneOlderEpochs(conversationId: string, currentEpoch: number): void {
    for (const [key, record] of this.parked) {
      if (
        record.conversationId === conversationId &&
        record.epoch < currentEpoch
      )
        this.parked.delete(key);
    }
  }

  clearAll(): void {
    this.parked.clear();
  }

  wakeDecision(
    conversationId: string,
    epoch: number,
    generation: number,
    deliverySequence: number,
    now: number,
  ): ParkWakeDecision {
    const record = this.parked.get(parkKey(conversationId, epoch));
    if (!record) return { kind: "wake", singleClaimAttempt: false };
    if (record.moved) return { kind: "parked" };
    if (generation > record.generation) {
      return { kind: "wake", singleClaimAttempt: false };
    }
    if (deliverySequence <= record.deliverySequence) {
      return { kind: "parked" };
    }
    if (now < record.notBeforeMs) {
      return { kind: "defer", notBeforeMs: record.notBeforeMs };
    }
    return { kind: "wake", singleClaimAttempt: record.failures > 0 };
  }
}

const defaultMaxParkEntries = 1024;

const maxParkBackoffMs = 5 * 60_000;

const baseParkBackoffMs = 2_000;

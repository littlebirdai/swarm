import type { PilotOptions } from "./codex-pilot-settings.js";
import type { ClaimGrant } from "@codecast/edge-client";
import type { ProviderOwnedSession } from "@codecast/provider-adapter";
import { decideEscape, type EscapeSkipReason } from "../escapeInterrupt.js";
import { OwnedOpenError } from "./codex-pilot-settings.js";
import { CodexOwnedPilot } from "./codex-owned-pilot.js";
import type { OwnedRuntimeProfile } from "./driver.js";
import type { ExecutionWorkItem } from "./work-feed-parser.js";

export type OwnedInterruptRequest = {
  readonly pressedAt?: number | null;
  readonly lastInjectedAt?: number | null;
  readonly run?: number;
  readonly fencingToken?: string | null;
  readonly turn?: string | null;
};

export type OwnedInterruptOutcome =
  | { readonly status: "interrupted"; readonly turn: string }
  | { readonly status: "no_active_turn" }
  | { readonly status: "stale_turn" }
  | { readonly status: "skip"; readonly reason: EscapeSkipReason }
  | { readonly status: "error"; readonly message: string };

export async function interruptOwnedPilotSession(
  target: {
    readonly session?: ProviderOwnedSession;
    readonly claim?: ClaimGrant;
    readonly stopping: boolean;
    readonly currentTurn: {
      readonly turn: string;
      readonly startedAt: number;
    } | null;
    readonly signal: AbortSignal;
  },
  request: OwnedInterruptRequest,
): Promise<OwnedInterruptOutcome> {
  const { session, claim, stopping, currentTurn, signal } = target;
  if (request.turn === null) return { status: "no_active_turn" };
  if (!session || !claim || stopping) return { status: "no_active_turn" };
  if (request.run !== undefined && request.run !== claim.run)
    return { status: "stale_turn" };
  if (
    request.fencingToken !== undefined &&
    request.fencingToken !== claim.fencing_token
  )
    return { status: "stale_turn" };
  const now = Date.now();
  if (request.turn !== undefined) {
    const ageVerdict = decideEscape({
      pressedAt: request.pressedAt,
      now,
      lastInjectedAt: null,
      turnActive: true,
    });
    if (ageVerdict.action === "skip")
      return { status: "skip", reason: ageVerdict.reason };
    if (!currentTurn || currentTurn.turn !== request.turn)
      return { status: "stale_turn" };
  } else {
    return { status: "no_active_turn" };
  }
  const targetTurn = request.turn;
  const outcome = await session.interrupt(
    {
      expected: {
        run: claim.run,
        fencing_token: claim.fencing_token,
        turn: targetTurn,
      },
    },
    signal,
  );
  if (outcome.status === "applied")
    return { status: "interrupted", turn: targetTurn };
  if (outcome.status === "stale") return { status: "stale_turn" };
  if (outcome.status === "closed") return { status: "no_active_turn" };
  if (outcome.status === "unsupported")
    return {
      status: "error",
      message: `Owned session does not support interrupt (${outcome.requires})`,
    };
  return { status: "error", message: outcome.message };
}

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
      if (!work.disposal && !ENDED_BINDING_STATES.has(work.state))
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
    private readonly isStopped: () => boolean,
    private readonly create: OwnedChildFactory,
  ) {}

  get(conversationId: string, epoch: number): CodexOwnedPilot | undefined {
    return this.children.get(ownedChildKey(conversationId, epoch));
  }

  activeForConversation(conversationId: string): CodexOwnedPilot | undefined {
    let best: CodexOwnedPilot | undefined;
    for (const child of this.children.values()) {
      if (child.conversationId !== conversationId || child.closed) continue;
      if (!best || child.epoch > best.epoch) best = child;
    }
    return best;
  }

  interrupt(
    conversationId: string,
    request: OwnedInterruptRequest,
  ): Promise<OwnedInterruptOutcome | null> {
    const child = this.activeForConversation(conversationId);
    return child
      ? interruptOwnedPilotSession(child.interruptTarget(), request)
      : Promise.resolve(null);
  }

  async resolveResume(
    conversationId: string,
    epoch: number,
    generation: number,
    deliverySequence: number,
    restartGeneration: number,
    spawn: () => CodexOwnedPilot | undefined,
  ): Promise<
    | { kind: "parked" }
    | { kind: "defer"; notBeforeMs: number }
    | { kind: "wake"; pilot: CodexOwnedPilot; singleClaimAttempt: boolean }
  > {
    const existing = this.get(conversationId, epoch);
    let singleClaimAttempt: boolean | undefined;
    let pilot: CodexOwnedPilot | undefined;
    if (existing) {
      if (
        !existing.closed &&
        (!existing.claimed || restartGeneration <= existing.restartGeneration)
      ) {
        pilot = existing;
      } else if (
        existing.closed &&
        generation <= existing.parkState.resumeGeneration &&
        deliverySequence <= existing.parkState.deliverySequence
      ) {
        return { kind: "parked" };
      } else {
        const restarting =
          !existing.closed && restartGeneration > existing.restartGeneration;
        try {
          await existing.close(restarting ? "restart" : "stop");
        } catch (error) {
          if (!existing.execution.stuck) throw error;
          return { kind: "defer", notBeforeMs: Date.now() + 1_000 };
        }
        if (this.isStopped()) return { kind: "parked" };
        if (restarting) singleClaimAttempt = false;
      }
    }
    if (!pilot) {
      if (singleClaimAttempt === undefined) {
        const decision = this.registry.wakeDecision(
          conversationId,
          epoch,
          generation,
          deliverySequence,
          Date.now(),
        );
        if (decision.kind !== "wake") return decision;
        singleClaimAttempt = decision.singleClaimAttempt;
      }
      pilot = spawn();
      if (!pilot) return { kind: "parked" };
    }
    return {
      kind: "wake",
      pilot,
      singleClaimAttempt: pilot.recordWake(
        generation,
        deliverySequence,
        restartGeneration,
        singleClaimAttempt,
      ),
    };
  }

  hasOlderChild(id: string, epoch: number) {
    return [...this.children.values()].some(
      (child) => child.conversationId === id && child.epoch < epoch,
    );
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
        throw new OwnedOpenError("previous run still stopping", false);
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

  async retain(
    active: ReadonlySet<string>,
    present?: ReadonlySet<string>,
  ): Promise<void> {
    try {
      await Promise.all(
        [...this.children]
          .filter(([key]) => !active.has(key))
          .map(([, child]) => child.close()),
      );
    } finally {
      if (present) this.registry.retainConversations(present);
    }
  }

  async closeConversation(conversationId: string): Promise<void> {
    await Promise.all(
      [...this.children.values()]
        .filter((child) => child.conversationId === conversationId)
        .map((child) => child.close()),
    );
    this.registry.forgetConversation(conversationId);
  }

  async closeUnclaimed(conversationId: string, epoch: number): Promise<void> {
    const child = this.get(conversationId, epoch);
    if (child && !child.claimed) await child.close();
  }

  ownsThread(threadId: string): boolean {
    return [...this.children.values()].some((pilot) =>
      pilot.ownsThread(threadId),
    );
  }

  parkingCandidates() {
    return [...this.children.values()].flatMap((child) => {
      const pid = child.getProcessId();
      return child.conversationId && pid
        ? [{ id: child.conversationId, pid, park: () => child.parkIfIdle() }]
        : [];
    });
  }

  processIds(parentPid?: number): number[] {
    const childPids = [...this.children.values()].flatMap((pilot) =>
      pilot.getProcessIds(),
    );
    return parentPid === undefined ? childPids : [parentPid, ...childPids];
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

  hasConversation(id: string) {
    return [...this.parked.values()].some(
      (record) => record.conversationId === id,
    );
  }

  retainConversations(present: ReadonlySet<string>) {
    for (const [key, record] of this.parked)
      if (!present.has(record.conversationId)) this.parked.delete(key);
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

export function createCodexOwnedPilot(
  options: PilotOptions,
): CodexOwnedPilot | undefined {
  if (!options.bearer) {
    options.log("[owned-codex] pilot requires daemon auth");
    return;
  }
  return new CodexOwnedPilot(undefined, options);
}

export type OwnedPilotExecutionState =
  | { phase: "open" }
  | { phase: "closing" | "stuck" | "closed"; reason: "stop" | "restart" };

export type OwnedPilotExecutionEvent =
  | { phase: "closing"; reason: "stop" | "restart" }
  | { phase: "stuck" | "closed" };

export function transitionOwnedPilotExecution(
  state: OwnedPilotExecutionState,
  event: OwnedPilotExecutionEvent,
): OwnedPilotExecutionState {
  if (state.phase === "closed") return state;
  if (state.phase === "open") {
    if (event.phase === "closing") return event;
    return event.phase === "stuck" ? { phase: "stuck", reason: "stop" } : state;
  }
  return event.phase === "closing"
    ? state
    : { phase: event.phase, reason: state.reason };
}

export class OwnedPilotExecution {
  private state: OwnedPilotExecutionState = { phase: "open" };
  get closed() {
    return this.state.phase !== "open";
  }
  get stuck() {
    return this.state.phase === "stuck";
  }
  get restarting() {
    return this.state.phase !== "open" && this.state.reason === "restart";
  }
  apply(event: OwnedPilotExecutionEvent) {
    this.state = transitionOwnedPilotExecution(this.state, event);
  }
}

import type {
  StartDecision,
  StartRequest,
} from "@codecast/machines/memory-brake";

export type FencedStartGateOutcome =
  | { kind: "start" }
  | { kind: "hold"; notBeforeMs: number }
  | { kind: "cancelled" };

export const FENCED_START_RECHECK_MS = 15_000;

export function hostLiveRuns(
  legacySessions: number,
  ownedChildren: Iterable<{ readonly closed: boolean }>,
): number {
  let live = legacySessions;
  for (const child of ownedChildren) if (!child.closed) live += 1;
  return live;
}
export const ADMITTED_START_GRACE_MS = 60_000;

export type FencedStartGateDeps = {
  decide(request: StartRequest): Promise<StartDecision | undefined>;
  liveRuns(): number;
  now?: () => number;
  log?: (line: string) => void;
  recheckMs?: number;
  admittedGraceMs?: number;
};

export class FencedStartGate {
  private readonly heldSince = new Map<string, number>();
  private readonly admitted = new Map<string, number>();
  private chain: Promise<unknown> = Promise.resolve();
  private closed = false;

  constructor(private readonly deps: FencedStartGateDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  admit(conversationId: string): Promise<FencedStartGateOutcome> {
    const run = this.chain.then(() => this.decideOne(conversationId));
    this.chain = run.catch(() => {});
    return run;
  }

  private async decideOne(
    conversationId: string,
  ): Promise<FencedStartGateOutcome> {
    if (this.closed) return { kind: "cancelled" };
    const graceMs = this.deps.admittedGraceMs ?? ADMITTED_START_GRACE_MS;
    const recheckMs = this.deps.recheckMs ?? FENCED_START_RECHECK_MS;
    const startedAt = this.now();
    for (const [id, at] of this.admitted)
      if (startedAt - at >= graceMs) this.admitted.delete(id);
    if (this.admitted.has(conversationId)) return { kind: "start" };
    let decision: StartDecision | undefined;
    try {
      decision = await this.deps.decide({
        urgent: false,
        activeRuns: this.deps.liveRuns() + this.admitted.size,
        heldSince: this.heldSince.get(conversationId),
      });
    } catch {
      if (this.closed) return { kind: "cancelled" };
      return { kind: "hold", notBeforeMs: this.now() + recheckMs };
    }
    if (this.closed) return { kind: "cancelled" };
    const now = this.now();
    if (!decision || decision.admit) {
      this.heldSince.delete(conversationId);
      this.admitted.set(conversationId, now);
      if (decision && decision.via !== "clear")
        this.deps.log?.(
          `[BRAKE] background start conv=${conversationId.slice(0, 12)} admitted (${decision.via}): ${decision.reason ?? "no memory pressure"}`,
        );
      return { kind: "start" };
    }
    if (!this.heldSince.has(conversationId)) {
      this.heldSince.set(conversationId, decision.heldSince);
      this.deps.log?.(
        `[BRAKE] background start conv=${conversationId.slice(0, 12)} held: ${decision.reason}`,
      );
    }
    return {
      kind: "hold",
      notBeforeMs: Math.min(decision.releaseAt, now + recheckMs),
    };
  }

  release(conversationId: string): void {
    this.admitted.delete(conversationId);
    this.heldSince.delete(conversationId);
  }

  retain(present: ReadonlySet<string>): void {
    for (const id of [...this.admitted.keys(), ...this.heldSince.keys()])
      if (!present.has(id)) this.release(id);
  }

  close(): void {
    this.closed = true;
    this.admitted.clear();
    this.heldSince.clear();
  }
}

import type { ParkedPilotRegistry } from "./codex-pilot-cleanup.js";
import type { CodexOwnedPilot } from "./codex-owned-pilot.js";
import type { ExecutionWorkItem } from "./work-feed-parser.js";

export const MAX_OWNED_CODEX_CHILDREN = 32;
export const OWNED_CODEX_CHILD_IDLE_MS = 30 * 60_000;
export const OWNED_CODEX_CHILD_SWEEP_MS = 5 * 60_000;
export const ownedChildKey = (conversationId: string, epoch: number) =>
  JSON.stringify([conversationId, epoch]);

const ENDED_BINDING_STATES = new Set(["stopped", "quarantined", "failed"]);

export function activeChildKeys(
  work: readonly ExecutionWorkItem[],
): Set<string> {
  const keys = new Set<string>();
  for (const item of work) {
    for (const { state, request } of item.bindings)
      if (!ENDED_BINDING_STATES.has(state))
        keys.add(ownedChildKey(item.conversationId, request.target.epoch));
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

  acquire(conversationId: string, epoch: number): CodexOwnedPilot | undefined {
    const key = ownedChildKey(conversationId, epoch);
    let child = this.children.get(key);
    if (!child && this.children.size >= MAX_OWNED_CODEX_CHILDREN) {
      this.log(
        `[owned-codex] refused ${conversationId}: ${MAX_OWNED_CODEX_CHILDREN} owned Codex sessions are open`,
      );
      return;
    }
    if (!child) {
      child = this.create(
        conversationId,
        epoch,
        (closed) => {
          this.children.delete(key);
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
    busy: ReadonlySet<string>,
    now = Date.now(),
  ): Promise<void> {
    const closing: Promise<void>[] = [];
    for (const [key, child] of this.children) {
      const keep =
        active.has(key) &&
        (busy.has(child.conversationId ?? "") || !child.isIdle(now));
      if (!keep) closing.push(this.closeChild(child));
    }
    await Promise.all(closing);
  }

  async closeConversation(conversationId: string): Promise<void> {
    await Promise.all(
      [...this.children.values()]
        .filter((child) => child.conversationId === conversationId)
        .map((child) => this.closeChild(child)),
    );
  }

  async closeUnclaimed(conversationId: string, epoch: number): Promise<void> {
    const child = this.get(conversationId, epoch);
    if (child && !child.claimed) await this.closeChild(child);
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

import {
  assertRemoteInputAllowed,
  observedWatchState,
  WatchOnlyInjectionRefusedError,
} from "./watch-adopt.js";
import {
  materializeFileTags,
  type AttachedFileRef,
} from "@codecast/daemon/fileAttachment";
import { STEER_BATON_CAPABILITY } from "@codecast/edge-contract";
import { isOwnedBinding, type RuntimeDriverRegistry } from "./driver.js";
import type {
  BindingWork as FeedBindingWork,
  ExecutionWorkItem,
  WorktreeRetirement,
} from "./work-feed-parser.js";
import type { CodexOwnedPilot } from "./codex-owned-pilot.js";
import type {
  Delivery,
  ReadyBinding,
} from "@codecast/agent-clients/executionBinding";
import type { ConvexExecutionControlPlane } from "./convexControlPlane.js";
import type { ExecutionCoordinator } from "./coordinator.js";
import type { EnsureBindingRequest } from "./types.js";
import { ExecutionCoordinatorError } from "./types.js";
import type { RuntimeDriver } from "./driver.js";

export function requestFingerprint(request: EnsureBindingRequest): string {
  return JSON.stringify({
    target: request.target,
    configuration: request.configuration,
    ownerDeviceId: request.ownerDeviceId,
    daemonBootId: request.daemonBootId,
    requiredCapabilities: [...request.requiredCapabilities].sort(),
    protocolVersion: request.protocolVersion,
  });
}

export function isStoppedConversationError(error: unknown): boolean {
  return (
    error instanceof ExecutionCoordinatorError &&
    (error.code === "CONVERSATION_STOPPED" ||
      error.failure?.code === "EXECUTION_CONVERSATION_STOPPED")
  );
}

export async function abandonStoppedStart(
  driver: RuntimeDriver,
  binding: ReadyBinding,
  markStopped: () => void,
): Promise<never> {
  try {
    await driver.stop(binding);
  } catch {}
  try {
    markStopped();
  } catch {}
  throw new ExecutionCoordinatorError(
    "CONVERSATION_STOPPED",
    "Conversation was stopped during startup",
  );
}

export function assertLegacyDeliveryEnvelope(
  message: Record<string, unknown>,
): void {
  if (
    message.delivery_protocol_version !== undefined ||
    message.delivery_id !== undefined ||
    message.conversation_sequence !== undefined ||
    message.execution_epoch !== undefined ||
    message.delivery_status !== undefined ||
    message.active_delivery_attempt_id !== undefined
  ) {
    throw new Error("FENCED_MESSAGE_ON_LEGACY_DELIVERY_RAIL");
  }
}

export interface BindingWork {
  binding: ReadyBinding;
  request: EnsureBindingRequest;
  state: "ready" | "stopped" | "quarantined";
}

export interface FencedDrainDeps {
  controlPlane: ConvexExecutionControlPlane;
  coordinator: ExecutionCoordinator;
  prepareText: (text: string) => Promise<string>;
  resolveImage?: (storageId: string) => Promise<string | null>;
}

export interface SuccessorHandoffDeps {
  controlPlane: ConvexExecutionControlPlane;
  drivers: RuntimeDriverRegistry;
  drain: (
    binding: ReadyBinding,
    request: EnsureBindingRequest,
  ) => Promise<void>;
}

async function drainFencedDeliveries(
  deps: FencedDrainDeps,
  binding: ReadyBinding,
  request: EnsureBindingRequest,
): Promise<void> {
  for (let index = 0; index < 1024; index += 1) {
    const claim = await deps.controlPlane.claimNextDelivery(binding);
    if (!("permit" in claim)) return;
    const input: Array<Delivery["input"][number]> = [];
    try {
      const text = await deps.prepareText(claim.delivery.content);
      input.push({ type: "text", text });
      for (const storageId of claim.delivery.imageStorageIds) {
        if (!deps.resolveImage)
          throw new Error("fenced image resolver is unavailable");
        const localPath = await deps.resolveImage(storageId);
        if (!localPath)
          throw new Error(`could not resolve fenced image ${storageId}`);
        input.push({ type: "local-image", path: localPath });
      }
    } catch (error) {
      await deps.controlPlane.releaseClaimBeforeEffect(
        claim.permit,
        "input preparation failed before delivery/start",
        error instanceof Error ? error.message : String(error),
      );
      return;
    }
    const permit = await deps.controlPlane.startDelivery(claim.permit);
    const outcome = await deps.coordinator.deliver({
      binding: request,
      permit,
      delivery: {
        messageId: claim.delivery.messageId,
        deliveryId: claim.delivery.deliveryId,
        conversationSequence: claim.delivery.conversationSequence,
        input,
      },
    });
    if (outcome.state !== "delivered") return;
  }
  throw new Error("FENCED_DELIVERY_DRAIN_LIMIT");
}

export async function handOffToSuccessor(
  deps: SuccessorHandoffDeps,
  current: BindingWork,
  successor: ReadyBinding,
  policy: "drain-current" | "cancel-unstarted",
  currentOwned: boolean,
): Promise<void> {
  if (current.state === "ready") {
    if (policy === "drain-current" && !currentOwned)
      await deps.drain(current.binding, current.request);
    const driver = deps.drivers.resolve(
      current.binding.actualAgent,
      current.binding.transport,
    );
    await driver.stop(current.binding);
    const disposition = await deps.controlPlane.publishRuntimeDisposition(
      current.binding,
      "stopped",
      `successor epoch ${successor.epoch} ready`,
    );
    if (!disposition.accepted) throw new Error("STALE_RUNTIME_DISPOSITION");
  }
  for (let batch = 0; batch < 1024; batch += 1) {
    const activation = await deps.controlPlane.activateSuccessor({
      current: current.binding,
      successor,
    });
    if (activation.activated) break;
    if (!activation.remainingCancellations) {
      throw new Error("SUCCESSOR_ACTIVATION_STALLED");
    }
    if (batch === 1023) throw new Error("SUCCESSOR_ACTIVATION_BATCH_LIMIT");
  }
}

export type OwnedLaunchEdge = (
  operation:
    | "boot.reconciled"
    | "worktree-retirement.confirm"
    | "runtime.quarantine-stopped"
    | "move.source-stopped",
  body: Record<string, string | number | boolean>,
) => Promise<void>;

export async function retireOwnedWorktrees(input: {
  retirements: readonly WorktreeRetirement[];
  work: readonly ExecutionWorkItem[];
  pilot?: CodexOwnedPilot;
  edge?: OwnedLaunchEdge;
  machine: string;
  boot: string;
  log: (message: string) => void;
}): Promise<boolean> {
  if (!input.edge) return true;
  const edge = input.edge;
  const handled = await Promise.all(
    input.retirements.map(async (retirement) => {
      try {
        if (
          input.work.some(
            ({ conversationId }) =>
              conversationId === retirement.conversationId,
          ) ||
          input.pilot?.children.get(retirement.conversationId, retirement.epoch)
        )
          return false;
        const { retireOwnedWorktree } = await import("./owned-worktree.js");
        await retireOwnedWorktree(retirement);
        await edge("worktree-retirement.confirm", {
          v: 1,
          machine: input.machine,
          boot: input.boot,
          retirement_id: retirement.id,
        });
        return true;
      } catch (error) {
        input.log(
          `[owned-worktree] retirement failed for ${retirement.worktreePath}: ${String(error)}`,
        );
        return false;
      }
    }),
  );
  return handled.every(Boolean);
}

export async function stopOwnedMoveSource(
  item: ExecutionWorkItem,
  pilot: CodexOwnedPilot | undefined,
  edge: OwnedLaunchEdge | undefined,
  bootId: string,
) {
  if (!item.moveSource || !pilot) return;
  const { moveId, epoch } = item.moveSource;
  const work = item.bindings.find(({ binding }) => binding?.epoch === epoch);
  const binding = work?.binding;
  if (!binding) return;
  if (pilot.children.get(item.conversationId, epoch)) {
    await pilot.stopSourceForMove(binding, moveId);
    return;
  }
  if (!edge || !work) return;
  const { stopUntrackedOwnedEpoch } = await import("./owned-worktree.js");
  if (!(await stopUntrackedOwnedEpoch(work.request))) return;
  await edge("move.source-stopped", {
    v: 1,
    session: item.conversationId,
    run: epoch,
    move_id: moveId,
    boot: bootId,
    parked: true,
  });
}
export async function prepareOwnedHandoff(input: {
  item: ExecutionWorkItem;
  bootId: string;
  controlPlane: ConvexExecutionControlPlane;
  coordinator: ExecutionCoordinator;
  pilot: CodexOwnedPilot | undefined;
  prepareText: (text: string) => Promise<string>;
  stopPolling: () => void;
}): Promise<
  { kind: "wait" } | { kind: "stopped"; binding: BindingWork } | undefined
> {
  const { item, bootId, controlPlane, pilot } = input;
  const intent = item.pendingIntent;
  const pending = item.pendingEpoch ?? intent?.request.target.epoch;
  if (pending === undefined) return;
  const child = pilot?.children.get(item.conversationId, item.currentEpoch);
  const predecessor = item.bindings.find(
    ({ binding }) => binding?.epoch === item.currentEpoch,
  );
  if (child && !child.closed && predecessor?.binding) {
    await child.activate(predecessor.binding, predecessor.request);
  }
  if (intent) {
    if (intent.request.daemonBootId !== bootId)
      throw new Error("FENCED_INTENT_BOOT_HANDSHAKE_MISMATCH");
    await controlPlane.requestSuccessor({
      conversationId: item.conversationId,
      intentId: intent.intentId,
      expectedCurrentEpoch: intent.expectedCurrentEpoch,
      policy: intent.policy,
      request: intent.request,
      fencingToken: child?.successorFencingToken(),
    });
  }
  if (
    predecessor?.state !== "ready" ||
    !predecessor.binding ||
    !isOwnedBinding(predecessor.binding)
  )
    return;
  const binding = predecessor.binding;
  const publish = async (token?: string) => {
    const result = await controlPlane.publishRuntimeDisposition(
      binding,
      "stopped",
      `successor epoch ${pending} ready to start`,
      token,
    );
    if (!result.accepted) throw new Error("STALE_RUNTIME_DISPOSITION");
  };
  input.stopPolling();
  if (child) {
    const sendNew = (item.pendingPolicy ?? intent?.policy) === "drain-current";
    if (
      !child.closed &&
      !(await child.drain(
        binding,
        input.coordinator,
        input.prepareText,
        sendNew,
      ))
    )
      return { kind: "wait" };
    const active = input.coordinator.getActiveDelivery(item.conversationId);
    if (active && (active.state === "ambiguous" || active.state === "running"))
      return { kind: "wait" };
    await child.closeForSuccessor(publish);
  } else {
    await publish();
  }
  return {
    kind: "stopped",
    binding: { binding, request: predecessor.request, state: "stopped" },
  };
}

export async function processExecutionItems(
  work: ExecutionWorkItem[],
  handle: (item: ExecutionWorkItem) => Promise<void>,
  onError: (item: ExecutionWorkItem, error: unknown) => Promise<void>,
  stopped: () => boolean,
): Promise<void> {
  await Promise.all(
    work.map(async (item) => {
      if (stopped()) return;
      try {
        await handle(item);
      } catch (error) {
        if (
          isStoppedConversationError(error) ||
          (error instanceof ExecutionCoordinatorError &&
            error.code === "START_HELD")
        )
          return;
        const owned = item.bindings.some(
          ({ request, binding }) =>
            request.requiredCapabilities.includes(STEER_BATON_CAPABILITY) ||
            (binding && isOwnedBinding(binding)),
        );
        if (!owned) throw error;
        await onError(item, error);
      }
    }),
  );
}

export async function proveStoppedRuntime(input: {
  work: FeedBindingWork;
  pilot?: CodexOwnedPilot;
  controlPlane: ConvexExecutionControlPlane;
  edge?: OwnedLaunchEdge;
}): Promise<boolean> {
  const { work, pilot, controlPlane, edge } = input;
  const { request, operationId, suspectedRuntimeId } = work;
  if (!work.daemonBootMatch) return false;
  const { conversationId, epoch } = request.target;
  try {
    await pilot?.children.get(conversationId, epoch)?.close();
  } catch {
    return false;
  }
  const { stopUntrackedOwnedEpoch } = await import("./owned-worktree.js");
  if (!(await stopUntrackedOwnedEpoch(request))) return false;
  if (work.state === "start-ambiguous" && operationId) {
    await controlPlane.confirmAmbiguousStartStopped(request, operationId);
    return true;
  }
  if (work.state !== "quarantined" || !suspectedRuntimeId || !edge)
    return false;
  await edge("runtime.quarantine-stopped", {
    v: 1,
    machine: request.ownerDeviceId,
    boot: request.daemonBootId,
    session: conversationId,
    run: epoch,
    runtime_id: suspectedRuntimeId,
  });
  return true;
}

export async function readyWorkBindings(input: {
  item: ExecutionWorkItem;
  bootId: string;
  coordinator: ExecutionCoordinator;
  stoppedPredecessor?: BindingWork;
  stopped: () => boolean;
  log: (message: string) => void;
}): Promise<Map<number, BindingWork>> {
  const { item, stoppedPredecessor, bootId, coordinator, stopped, log } = input;
  const ready = new Map<number, BindingWork>();
  if (stoppedPredecessor) ready.set(item.currentEpoch, stoppedPredecessor);
  for (const work of item.bindings) {
    if (stopped()) return ready;
    if (stoppedPredecessor && work.request.target.epoch === item.currentEpoch)
      continue;
    if (
      (work.state === "stopped" || work.state === "quarantined") &&
      work.binding
    ) {
      ready.set(work.binding.epoch, {
        binding: work.binding,
        request: work.request,
        state: work.state,
      });
      continue;
    }
    if (["stopped", "quarantined", "start-ambiguous"].includes(work.state))
      continue;
    const request = work.daemonBootMatch
      ? work.request
      : { ...work.request, daemonBootId: bootId };
    if (!work.daemonBootMatch) {
      log(
        `[fenced-execution] recovering ${item.conversationId} epoch ${work.request.target.epoch} from terminated daemon boot`,
      );
    }
    const binding = await coordinator.ensureBinding(request);
    if (stopped()) return ready;
    ready.set(binding.epoch, { binding, request, state: "ready" });
  }
  return ready;
}

export async function prepareFencedText(
  text: string,
  resolveFile?: (ref: AttachedFileRef) => Promise<string | null>,
): Promise<string> {
  return resolveFile ? materializeFileTags(text, resolveFile) : text;
}

export function drainFencedRuntimeWork(
  runtime: Pick<FencedDrainDeps, "controlPlane" | "coordinator">,
  binding: ReadyBinding,
  request: EnsureBindingRequest,
  resolveFile: Parameters<typeof prepareFencedText>[1],
  resolveImage: FencedDrainDeps["resolveImage"],
): Promise<void> {
  try {
    assertRemoteInputAllowed(observedWatchState);
  } catch (error) {
    if (error instanceof WatchOnlyInjectionRefusedError)
      return Promise.resolve();
    throw error;
  }
  return drainFencedDeliveries(
    {
      controlPlane: runtime.controlPlane,
      coordinator: runtime.coordinator,
      prepareText: (text) => prepareFencedText(text, resolveFile),
      resolveImage,
    },
    binding,
    request,
  );
}

export class DeferredExecutionWakes {
  private readonly wakes = new Map<
    string,
    {
      notBeforeMs: number;
      item: ExecutionWorkItem;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(
    private readonly stopped: () => boolean,
    private readonly process: (item: ExecutionWorkItem) => void,
  ) {}

  keys() {
    return this.wakes.keys();
  }
  get(id: string) {
    return this.wakes.get(id);
  }

  cancel(id: string) {
    clearTimeout(this.wakes.get(id)?.timer);
    this.wakes.delete(id);
  }

  schedule(item: ExecutionWorkItem, notBeforeMs: number) {
    if (this.stopped()) return;
    const id = item.conversationId;
    const existing = this.wakes.get(id);
    if (existing?.notBeforeMs === notBeforeMs) {
      existing.item = item;
      return;
    }
    this.cancel(id);
    const entry = {
      item,
      notBeforeMs,
      timer: setTimeout(
        () => {
          if (this.stopped() || this.wakes.get(id) !== entry) return;
          this.wakes.delete(id);
          this.process(entry.item);
        },
        Math.max(0, notBeforeMs - Date.now()),
      ).unref(),
    };
    this.wakes.set(id, entry);
  }
}

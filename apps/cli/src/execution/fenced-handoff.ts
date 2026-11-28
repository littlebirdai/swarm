import type {
  Delivery,
  ReadyBinding,
} from "@codecast/agent-clients/executionBinding";
import type { ConvexExecutionControlPlane } from "./convexControlPlane.js";
import type { ExecutionCoordinator } from "./coordinator.js";
import type { RuntimeDriverRegistry } from "./driver.js";
import type { EnsureBindingRequest } from "./types.js";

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

export async function drainFencedDeliveries(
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

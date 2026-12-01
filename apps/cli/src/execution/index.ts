import { ownedShutdownDrainMs } from "./codex-pilot-cleanup.js";
import type { OwnedInterruptRequest } from "./codex-owned-children.js";
import {
  DaemonExecutionRuntime,
  type DaemonExecutionRuntimeOptions,
} from "./runtime-rail.js";
export * from "./types.js";
export * from "./controlPlane.js";
export * from "./convexControlPlane.js";
export * from "./driver.js";
export * from "./local-journal.js";
export * from "./coordinator.js";
export * from "./runtime-rail.js";
export * from "./drivers/managedTmux.js";
export * from "./drivers/codex-app-server.js";
export { createCodexOwnedPilot } from "./codex-owned-pilot.js";
export {
  assertLegacyDeliveryEnvelope,
  registerCodexExecutionDriver,
} from "./codex-pilot-settings.js";

let processRuntime: DaemonExecutionRuntime | null = null;

export function getProcessExecutionRuntime(
  options: DaemonExecutionRuntimeOptions,
): DaemonExecutionRuntime {
  processRuntime ??= new DaemonExecutionRuntime(options);
  return processRuntime;
}

export async function forgetProcessExecutionConversation(
  conversationId: string,
): Promise<void> {
  await processRuntime?.forgetConversation(conversationId);
}

export const interruptProcessExecutionConversation = (
  id: string,
  req: OwnedInterruptRequest,
) => processRuntime?.interruptConversation(id, req) ?? Promise.resolve(null);

export function processExecutionOwnedChildren() {
  return processRuntime?.ownedPilot?.children.values() ?? [];
}

export function processExecutionHasWorkInFlight() {
  return [...(processRuntime?.ownedPilot?.children.values() ?? [])].some(
    (child) => child.hasWorkInFlight,
  );
}

export function stopProcessExecutionForUpgrade() {
  if (!processRuntime) return;
  return Promise.race([processRuntime.stop(), Bun.sleep(ownedShutdownDrainMs)]);
}

export function parkProcessExecutionConversation(id: string) {
  return processRuntime?.parkOwnedConversation(id);
}

export function ownsProcessExecutionConversation(id: string) {
  const pilot = processRuntime?.ownedPilot;
  return Boolean(
    pilot?.children.activeForConversation(id) ||
    pilot?.registry.hasConversation(id),
  );
}

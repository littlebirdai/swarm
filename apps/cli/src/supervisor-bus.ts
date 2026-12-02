import type { SupervisorBusHandle } from "@codecast/edge-supervisor";

type EdgeSupervisorModule = typeof import("@codecast/edge-supervisor");

export type LoadedSupervisor = {
  readonly edge: EdgeSupervisorModule;
  readonly bus: SupervisorBusHandle;
};

let loading: Promise<LoadedSupervisor> | undefined;
let closed = false;

export function loadSupervisor(): Promise<LoadedSupervisor> {
  if (closed) return Promise.reject(new Error("The supervisor bus is closed"));
  return (loading ??= import("@codecast/edge-supervisor").then(
    async (edge) => ({ edge, bus: await edge.openSupervisorBus() }),
  ));
}

export function sharedSupervisorBus(): Promise<SupervisorBusHandle> {
  return loadSupervisor().then(({ bus }) => bus);
}

export async function closeSharedSupervisorBus(): Promise<void> {
  closed = true;
  const current = loading;
  if (!current) return;
  const loaded = await current.catch(() => undefined);
  await loaded?.bus.dispose();
}

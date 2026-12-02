import {
  openSupervisorBus,
  type SupervisorBusHandle,
} from "@codecast/edge-supervisor/effect";

export async function withSharedBus<T extends { dispose(): Promise<void> }>(
  create: (bus: SupervisorBusHandle) => Promise<T>,
): Promise<T> {
  const bus = await openSupervisorBus();
  let service: T;
  try {
    service = await create(bus);
  } catch (error) {
    await bus.dispose();
    throw error;
  }
  const dispose = service.dispose.bind(service);
  return Object.assign(service, {
    dispose: async () => {
      try {
        await dispose();
      } finally {
        await bus.dispose();
      }
    },
  });
}

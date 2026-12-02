import { makeFacade } from "@codecast/effect-kit/effect";
import * as Layer from "effect/Layer";
import { SupervisorBus } from "./bus";

export interface SupervisorBusHandle {
  dispose(): Promise<void>;
}

const services = new WeakMap<SupervisorBusHandle, SupervisorBus["Service"]>();

export async function openSupervisorBus(): Promise<SupervisorBusHandle> {
  const facade = makeFacade(SupervisorBus.layer);
  let service: SupervisorBus["Service"];
  try {
    service = await facade.run(SupervisorBus);
  } catch (error) {
    await facade.dispose();
    throw error;
  }
  let disposing: Promise<void> | undefined;
  const handle: SupervisorBusHandle = {
    dispose: () => (disposing ??= facade.dispose()),
  };
  services.set(handle, service);
  return handle;
}

export function sharedBusLayer(
  handle: SupervisorBusHandle,
): Layer.Layer<SupervisorBus> {
  const service = services.get(handle);
  if (!service) throw new Error("Unknown supervisor bus handle");
  return Layer.succeed(SupervisorBus, service);
}

import type { SupervisorBus } from "@codecast/edge-supervisor/effect";
import * as Layer from "effect/Layer";
import { SessionProcess } from "./effect";
import type { SessionProcessOptions } from "./types";

export function sessionProcessServiceLayer(
  options: SessionProcessOptions,
  bus: Layer.Layer<SupervisorBus>,
) {
  return SessionProcess.layer(options).pipe(Layer.provideMerge(bus));
}

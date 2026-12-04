import type { MemoryBrakeSample } from "@swarm/machines/memory-brake";
import type { ResourcePoint } from "@swarm/machines/systemResources";

export function brakeSampleOf(point: ResourcePoint): MemoryBrakeSample {
  return {
    at: point.at,
    pressure: point.pressure,
    ...(point.swapUsedBytes === undefined
      ? {}
      : { swapUsedBytes: point.swapUsedBytes }),
    ...(point.swapInBytes === undefined
      ? {}
      : { swapInBytes: point.swapInBytes }),
  };
}

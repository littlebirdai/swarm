import type { MemoryBrakeSample } from "@codecast/machines/memory-brake";
import type { ResourcePoint } from "@codecast/machines/systemResources";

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

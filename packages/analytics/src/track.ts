import { captureErrorViaSink, trackViaSink } from "@platform/analytics/sink";
import type { SwarmEventName, SwarmEventProps } from "./events";

export function track<N extends SwarmEventName>(
  event: N,
  properties: SwarmEventProps<N>,
): void {
  trackViaSink(event, properties as Record<string, unknown>);
}

export function captureError(
  error: Error,
  context?: Record<string, unknown>,
): void {
  captureErrorViaSink(error, context);
}

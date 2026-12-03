import { captureErrorViaSink, trackViaSink } from "@platform/analytics/sink";
import type { CodecastEventName, CodecastEventProps } from "./events";

export function track<N extends CodecastEventName>(
  event: N,
  properties: CodecastEventProps<N>,
): void {
  trackViaSink(event, properties as Record<string, unknown>);
}

export function captureError(
  error: Error,
  context?: Record<string, unknown>,
): void {
  captureErrorViaSink(error, context);
}

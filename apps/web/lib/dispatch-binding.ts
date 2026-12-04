import { toast } from "sonner";
import { humanizeConvexError } from "@swarm/convex-errors/convexErrors";
import {
  dispatchRefusalReason,
  wasDispatchFailureReported,
} from "@swarm/client-hooks/dispatch-binding";

export * from "@swarm/client-hooks/dispatch-binding";

/**
 * A caller's toast for a failed write: nothing when the failure toast already
 * said it, otherwise the refusal's reason, never the raw Convex error with its
 * request id and stack.
 */
export function toastWriteError(error: unknown, fallback: string): void {
  if (wasDispatchFailureReported(error)) return;
  const reason = dispatchRefusalReason(
    humanizeConvexError(error, ""),
    fallback,
  );
  toast.error(reason.charAt(0).toUpperCase() + reason.slice(1));
}

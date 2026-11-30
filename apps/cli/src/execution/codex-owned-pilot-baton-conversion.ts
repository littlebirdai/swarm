import { BATON_CONVERTED_START_REASON } from "@codecast/edge-contract";

type QueuedPermit = { attempt_id: string; state: string };

export function makeBatonConversion() {
  let armed = false;
  return {
    arm() {
      armed = true;
    },
    startReply<T extends QueuedPermit>(queue: T[]): Response | undefined {
      const head = queue[0];
      if (!armed || head?.state !== "new") return;
      armed = false;
      queue[0] = { ...head, attempt_id: `${head.attempt_id}-converted` };
      return Response.json({
        v: 1,
        status: "rejected",
        reason: BATON_CONVERTED_START_REASON,
      });
    },
  };
}

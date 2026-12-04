import { api } from "@codecast/convex/convex/_generated/api";
import { useState } from "react";
import { useQueryNoThrow } from "../../hooks/useQueryNoThrow";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import {
  GATE_DEADLINE_MS,
  type ConnectAvailability,
} from "@codecast/client-models/simple/assistant-asks";

export * from "@codecast/client-models/simple/assistant-asks";

/** Pauses between asking again after no answer: a busy deployment answers late
 *  rather than never, and the screen follows when it does. */
const GATE_RETRY_MS = [4000, 8000, 16000];

/** A yes or no question to the deployment that keeps asking. `answer` is only
 *  ever what the deployment said: a dropped subscription or a failure is no
 *  answer yet, never a no. `late` turns true once the deadline passes without
 *  one, so a screen can stop waiting while the question is asked again. */
function useGate(
  query:
    | typeof api.whisk.connectAvailable
    | typeof api.assistant.incidents.thinkingAvailable,
): {
  answer: boolean | undefined;
  late: boolean;
} {
  const res = useQueryNoThrow(query, {}, { breakAfterMs: GATE_DEADLINE_MS });
  const [tries, setTries] = useState(0);
  const { error, retry } = res;
  useWatchEffect(() => {
    if (!error) return;
    const timer = setTimeout(
      () => {
        setTries((n) => n + 1);
        retry();
      },
      GATE_RETRY_MS[Math.min(tries, GATE_RETRY_MS.length - 1)],
    );
    return () => clearTimeout(timer);
  }, [error, retry, tries]);
  const answer = error ? undefined : res.data;
  return { answer, late: answer === undefined && (!!error || tries > 0) };
}

export function useConnectAvailable(): ConnectAvailability {
  const { answer, late } = useGate(api.whisk.connectAvailable);
  return { available: answer, failed: late };
}

/** Whether the assistant can think right now (assistant/incidents.ts
 *  thinkingAvailable): false only when the deployment says no, undefined
 *  until it answers. Asks show on anything but a no, since the send path turns
 *  a real outage into its own notice; a slow answer never reads as an outage. */
export function useThinkingAvailable(): boolean | undefined {
  return useGate(api.assistant.incidents.thinkingAvailable).answer;
}

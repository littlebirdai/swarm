import { THINKING_DOWN, useThinkingAvailable } from "./assistant-promise";
import { useAllowanceOut } from "./use-plan-figures";

export type HostedAskHold = { words: string; allowance: boolean };

export function useHostedAskGate(enabled = true): HostedAskHold | null {
  const allowance = useAllowanceOut(enabled);
  const down = useThinkingAvailable() === false;
  if (!enabled) return null;
  if (allowance) return { words: allowance, allowance: true };
  return down ? { words: THINKING_DOWN, allowance: false } : null;
}

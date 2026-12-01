import { useCallback, useRef, type RefObject } from "react";
import { useWatchEffect } from "./useWatchEffect";
import {
  optionDigit,
  OPTION_ARM_MS,
  plainCardKeyAllowed,
} from "../lib/numbered-option-keys";
import { keyScopeHasFocus } from "../shortcuts/keyOwnership";

export type NumberedOption = {
  onPick: () => void;
  disabled?: boolean;
};

export function useNumberedOptionKeys(
  options: readonly NumberedOption[],
  {
    enabled = true,
    triage = false,
    scope,
    identity = "",
  }: {
    enabled?: boolean;
    triage?: boolean;
    scope?: RefObject<HTMLElement | null>;
    identity?: string;
  },
): () => boolean {
  const armedAt = useRef(Number.POSITIVE_INFINITY);
  useWatchEffect(() => {
    armedAt.current = enabled
      ? Date.now() + OPTION_ARM_MS
      : Number.POSITIVE_INFINITY;
  }, [enabled, identity]);
  useWatchEffect(() => {
    if (!enabled || options.length === 0) return;
    const onKey = (e: KeyboardEvent) => {
      const index = optionDigit(e.key);
      if (index === null || index >= options.length) return;
      if (!plainCardKeyAllowed(e, scope?.current)) return;
      if (!triage && !keyScopeHasFocus(scope?.current)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const option = options[index];
      if (option.disabled || Date.now() < armedAt.current) return;
      option.onPick();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [enabled, triage, scope, options]);
  return useCallback(() => Date.now() >= armedAt.current, []);
}

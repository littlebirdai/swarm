import { createContext, useContext, useMemo, useRef } from "react";
import { useInboxStore } from "../store/inboxStore";
import { isReadableViewChannel } from "../store/scope-subscription-candidates";
import { newScopeViewOwner } from "../store/scope-view-targets";
import type {
  ScopeViewTarget,
  ScopeViewTargetKind,
} from "../store/scope-subscriptions";
import { useTabVisible } from "./usePagePresence";
import { useWatchEffect } from "./useWatchEffect";

export const ScopeViewTargetsOff = createContext(false);

export function useScopeViewTargets(targets: readonly ScopeViewTarget[]): void {
  const visible = useTabVisible();
  const disabled = useContext(ScopeViewTargetsOff);
  const owner = useRef<string | null>(null);
  const ownerId = (owner.current ??= newScopeViewOwner());
  useWatchEffect(() => {
    useInboxStore
      .getState()
      .setScopeViewTargets(ownerId, visible && !disabled ? targets : []);
  }, [ownerId, visible, disabled, targets]);
  useWatchEffect(
    () => () => useInboxStore.getState().setScopeViewTargets(ownerId, []),
    [ownerId],
  );
}

export function useScopeViewTarget(
  kind: ScopeViewTargetKind,
  id: string | null | undefined,
): void {
  const targets = useMemo(() => (id ? [{ kind, id }] : []), [kind, id]);
  useScopeViewTargets(targets);
}

export function useChatScopeViewTarget(
  id: string | null | undefined,
  enabled: boolean,
): void {
  const readable = useInboxStore(
    (state) => enabled && !!id && isReadableViewChannel(state, id),
  );
  useScopeViewTarget("channel", readable ? id : undefined);
}

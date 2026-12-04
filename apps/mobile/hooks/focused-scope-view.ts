import { useCallback, useEffect, useMemo, useRef } from "react";
import { useInboxStore } from "@codecast/client-store/inbox-store";
import { isReadableViewChannel } from "@codecast/client-store/scope-subscription-candidates";
import { newScopeViewOwner } from "@codecast/client-store/scope-view-targets";
import type {
  ScopeViewTarget,
  ScopeViewTargetKind,
} from "@codecast/client-store/scope-subscriptions";

type FocusEffect = (effect: () => void | (() => void)) => void;

export function createFocusedScopeViewHooks(useFocusEffect: FocusEffect) {
  function useFocusedScopeViewTargets(
    targets: readonly ScopeViewTarget[],
  ): void {
    const owner = useRef<string | null>(null);
    const ownerId = (owner.current ??= newScopeViewOwner());
    const focused = useRef(false);
    const latestTargets = useRef(targets);
    useEffect(() => {
      latestTargets.current = targets;
      if (focused.current)
        useInboxStore.getState().setScopeViewTargets(ownerId, targets);
    }, [ownerId, targets]);
    useFocusEffect(
      useCallback(() => {
        focused.current = true;
        useInboxStore
          .getState()
          .setScopeViewTargets(ownerId, latestTargets.current);
        return () => {
          focused.current = false;
          useInboxStore.getState().setScopeViewTargets(ownerId, []);
        };
      }, [ownerId]),
    );
  }

  function useFocusedScopeViewTarget(
    kind: ScopeViewTargetKind,
    id: string | null | undefined,
  ): void {
    const targets = useMemo(() => (id ? [{ kind, id }] : []), [kind, id]);
    useFocusedScopeViewTargets(targets);
  }

  function useFocusedChatScopeViewTarget(
    id: string | undefined,
    chatOn: boolean | undefined,
    unavailable: boolean,
  ): void {
    const readable = useInboxStore(
      (state) =>
        chatOn !== false &&
        !unavailable &&
        !!id &&
        isReadableViewChannel(state, id),
    );
    useFocusedScopeViewTarget("channel", readable ? id : undefined);
  }

  return {
    useFocusedScopeViewTarget,
    useFocusedScopeViewTargets,
    useFocusedChatScopeViewTarget,
  };
}

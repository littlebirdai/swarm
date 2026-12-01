import { useCallback, useMemo, useRef } from "react";
import { useInboxStore } from "@codecast/web/store/inboxStore";
import { isReadableViewChannel } from "@codecast/web/store/scope-subscription-candidates";
import {
  holdScopeViewTargets,
  newScopeViewOwner,
} from "@codecast/web/store/scope-view-targets";
import type {
  ScopeViewTarget,
  ScopeViewTargetKind,
} from "@codecast/web/store/scope-subscriptions";

type FocusEffect = (effect: () => void | (() => void)) => void;

export function createFocusedScopeViewHooks(useFocusEffect: FocusEffect) {
  function useFocusedScopeViewTargets(
    targets: readonly ScopeViewTarget[],
  ): void {
    const owner = useRef<string | null>(null);
    owner.current ??= newScopeViewOwner();
    useFocusEffect(
      useCallback(
        () => holdScopeViewTargets(owner.current as string, targets),
        [targets],
      ),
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

import { useMemo, useRef } from "react";
import { useInboxStore } from "../store/inboxStore";
import { isReadableViewChannel } from "../store/scope-subscription-candidates";
import {
  holdScopeViewTargets,
  newScopeViewOwner,
} from "../store/scope-view-targets";
import type {
  ScopeViewTarget,
  ScopeViewTargetKind,
} from "../store/scope-subscriptions";
import { useTabVisible } from "./usePagePresence";
import { useWatchEffect } from "./useWatchEffect";

export function useScopeViewTargets(targets: readonly ScopeViewTarget[]): void {
  const visible = useTabVisible();
  const owner = useRef<string | null>(null);
  owner.current ??= newScopeViewOwner();
  useWatchEffect(
    () =>
      visible
        ? holdScopeViewTargets(owner.current as string, targets)
        : undefined,
    [visible, targets],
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

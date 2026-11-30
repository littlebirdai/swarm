import { useRef } from "react";
import {
  holdScopeViewTarget,
  newScopeViewOwner,
} from "../store/scope-view-targets";
import type { ScopeViewTargetKind } from "../store/scope-subscriptions";
import { useWatchEffect } from "./useWatchEffect";

export function useScopeViewTarget(
  kind: ScopeViewTargetKind,
  id: string | null | undefined,
): void {
  const owner = useRef<string | null>(null);
  owner.current ??= newScopeViewOwner();
  useWatchEffect(
    () => holdScopeViewTarget(owner.current as string, kind, id),
    [kind, id],
  );
}

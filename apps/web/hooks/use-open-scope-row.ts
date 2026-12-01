import { useId } from "react";
import { useInboxStore } from "../store/inboxStore";
import { holdScopeViewTarget } from "../store/scope-view-targets";
import { findRemovedRow } from "../store/removed-rows";
import { useWatchEffect } from "./useWatchEffect";

type Kind = "task" | "plan" | "project" | "doc";

export function useOpenScopeRow(kind: Kind, ref: string | undefined) {
  const owner = useId();
  const removed = useInboxStore((state) =>
    ref ? findRemovedRow(state.removedRows, kind + "s", ref) : undefined,
  );
  useWatchEffect(
    () => holdScopeViewTarget(owner, kind, ref),
    [owner, kind, ref],
  );
  return removed;
}

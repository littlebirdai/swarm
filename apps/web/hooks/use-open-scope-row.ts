import { useId } from "react";
import { useInboxStore } from "../store/inboxStore";
import { holdScopeViewTarget } from "../store/scope-view-targets";
import { findRemovedRow } from "../store/removed-rows";
import { findEntityRow } from "../store/scope-subscription-candidates";
import { useWatchEffect } from "./useWatchEffect";

type Kind = "task" | "plan" | "project" | "doc";

export function useOpenScopeRow(kind: Kind, ref: string | undefined) {
  const owner = useId();
  const collection = `${kind}s` as "tasks" | "docs" | "plans" | "projects";
  const removed = useInboxStore((state) =>
    ref && !findEntityRow(state[collection], ref)
      ? findRemovedRow(state.removedRows, collection, ref)
      : undefined,
  );
  useWatchEffect(
    () => holdScopeViewTarget(owner, kind, ref),
    [owner, kind, ref],
  );
  return removed;
}

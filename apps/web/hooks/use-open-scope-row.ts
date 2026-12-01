import { useInboxStore } from "../store/inboxStore";
import { useScopeViewTarget } from "./use-scope-view-target";
import { findRemovedRow } from "../store/removed-rows";
import { findEntityRow } from "../store/scope-subscription-candidates";

type Kind = "task" | "plan" | "project" | "doc";

export function useOpenScopeRow(kind: Kind, ref: string | undefined) {
  const collection = `${kind}s` as "tasks" | "docs" | "plans" | "projects";
  const removed = useInboxStore((state) =>
    ref && !findEntityRow(state[collection], ref)
      ? findRemovedRow(state.removedRows, collection, ref)
      : undefined,
  );
  useScopeViewTarget(kind, ref);
  return removed;
}

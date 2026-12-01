import { useInboxStore } from "@codecast/web/store/inboxStore";
import { findRemovedRow } from "@codecast/web/store/removed-rows";
import { findEntityRow } from "@codecast/web/store/scope-subscription-candidates";
import { useFocusedScopeViewTarget } from "./use-focused-scope-view-target";

export type OpenScopeRowKind = "task" | "plan" | "project" | "doc";

export function useFocusedOpenScopeRow(
  kind: OpenScopeRowKind,
  ref: string | undefined,
  share?: string,
) {
  const collection = `${kind}s` as "tasks" | "docs" | "plans" | "projects";
  const held = useInboxStore(
    (state) => !!ref && !!findEntityRow(state[collection], ref),
  );
  const shareOnly = !!share && !held;
  const removed = useInboxStore((state) =>
    ref && !held && !shareOnly
      ? findRemovedRow(state.removedRows, collection, ref)
      : undefined,
  );
  useFocusedScopeViewTarget(kind, shareOnly ? undefined : ref);
  return removed;
}

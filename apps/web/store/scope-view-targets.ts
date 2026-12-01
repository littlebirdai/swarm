import { useInboxStore } from "./inboxStore";
import type {
  ScopeViewTarget,
  ScopeViewTargetKind,
} from "./scope-subscriptions";

let nextOwner = 0;

export function newScopeViewOwner(): string {
  nextOwner += 1;
  return `view-${nextOwner}`;
}

export function holdScopeViewTarget(
  owner: string,
  kind: ScopeViewTargetKind,
  id: string | null | undefined,
): () => void {
  return holdScopeViewTargets(owner, id ? [{ kind, id }] : []);
}

export function holdScopeViewTargets(
  owner: string,
  targets: readonly ScopeViewTarget[],
): () => void {
  if (!targets.length) return () => {};
  useInboxStore.getState().setScopeViewTargets(owner, targets);
  return () => useInboxStore.getState().setScopeViewTargets(owner, []);
}

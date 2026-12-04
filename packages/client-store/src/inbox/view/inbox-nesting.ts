import { getStoreRuntime } from "../../store-runtime";
import type { InboxSession } from "../../inbox-store";
import { isSpawnedWorker } from "../utils/session-classify";
import {
  isSubagentConversation,
  isAgentTeamWorker,
  nestParentIdOf,
} from "@codecast/convex/convex/ccAccountsShared";
import { isUnderRole, roleLeadIdsOf } from "@codecast/inbox/inboxProjection";

export function hoistNestedUnderParent(
  list: InboxSession[],
  nestWorkers = false,
): InboxSession[] {
  const present = new Set(list.map((s) => s._id));
  const nestParentOf = inboxNestParentOf(list, nestWorkers);
  const nestedHere = (s: InboxSession) => {
    const p = nestParentOf(s);
    return p && p !== s._id && present.has(p) ? p : null;
  };
  const kidsByParent = new Map<string, InboxSession[]>();
  for (const s of list) {
    const p = nestedHere(s);
    if (!p) continue;
    if (!kidsByParent.has(p)) kidsByParent.set(p, []);
    kidsByParent.get(p)!.push(s);
  }
  if (kidsByParent.size === 0) return list;
  const out: InboxSession[] = [];
  const emitted = new Set<string>();
  const emit = (s: InboxSession) => {
    if (emitted.has(s._id)) return;
    emitted.add(s._id);
    out.push(s);
    for (const kid of kidsByParent.get(s._id) ?? []) emit(kid);
  };
  for (const s of list) if (!nestedHere(s)) emit(s);

  for (const s of list) emit(s);
  return out;
}

export function nestedSessionIds(
  subsByParent: Map<string, InboxSession[]>,
): Set<string> {
  const ids = new Set<string>();
  for (const sessions of subsByParent.values()) {
    for (const session of sessions) ids.add(session._id);
  }
  return ids;
}

export function dropOrphanSubagents(
  list: InboxSession[],
  focusedId?: string | null,
  nestWorkers = false,
): InboxSession[] {
  const present = new Set(list.map((s) => s._id));
  const nestParentOf = inboxNestParentOf(list, nestWorkers);
  return list.filter((s) => {
    if (s._id === focusedId || s.is_pinned) return true;

    if (!isSubagentConversation(s) && !isAgentTeamWorker(s) && !isUnderRole(s))
      return true;
    const p = nestParentOf(s);
    return !!p && p !== s._id && present.has(p);
  });
}

export function inboxNestParentOf(
  rows: Iterable<InboxSession>,
  nestWorkers = false,
): (s: InboxSession) => string | null {
  const byId = new Map<string, InboxSession>();
  for (const r of rows) byId.set(r._id, r);
  const roleLeads = roleLeadIdsOf(byId.keys(), (id) => byId.get(id));
  let runHosts: Map<string, string> | null = null;
  const runHostOf = (runId: string) => {
    if (!runHosts) {
      runHosts = new Map();
      for (const r of byId.values()) {
        if (
          r.workflow_run_id &&
          !r.is_workflow_sub &&
          !r.is_workflow_primary &&
          !runHosts.has(r.workflow_run_id)
        )
          runHosts.set(r.workflow_run_id, r._id);
      }
    }
    return runHosts.get(runId) ?? null;
  };
  return (s) => {
    const shared = nestParentIdOf(s);
    if (shared) return shared;
    if (isUnderRole(s))
      return s.org_role_id ? (roleLeads.get(s.org_role_id) ?? null) : null;
    if (!nestWorkers || !isSpawnedWorker(s)) return null;
    const p = s.is_workflow_sub
      ? runHostOf(s.workflow_run_id!)
      : s.spawned_by_conversation_id!;
    return p && p !== s._id ? p : null;
  };
}

export function isModernFocused(
  ui:
    | {
        modern_style?: boolean;
        visual_style?: string;
        modern_focused?: boolean;
      }
    | undefined,
): boolean {
  return ui?.modern_focused === true && getStoreRuntime().showsModern(ui);
}

export function nestsWorkers(
  ui: { modern_style?: boolean; modern_focused?: boolean } | undefined,
): boolean {
  return isModernFocused(ui);
}

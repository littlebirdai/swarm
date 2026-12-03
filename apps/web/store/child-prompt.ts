import {
  rollupParentIdOf,
  type RollupRow,
} from "@codecast/inbox/inboxMembership";
import { childAskingAt } from "@codecast/inbox/inboxProjection";
import {
  pendingDecisionConvIds,
  sessionHasOpenQuestion,
} from "./decision-queue";

export type ChildPromptInfo = {
  conversation_id: string;
  title: string | null;
  kind: "permission" | "question" | "decision";
};

type RollupSession = RollupRow & {
  _id: string;
  title?: string | null;
  agent_status?: string | null;
  awaiting_input?: boolean | null;
  auq_open?: boolean | null;
  inbox_killed_at?: number | null;
  inbox_dismissed_at?: number | null;
  inbox_stashed_at?: number | null;
  child_asking?: boolean | null;
  child_asking_until?: number | null;
  child_prompt?: ChildPromptInfo | null;
  pending_api_error_kind?: string | null;
  agent_type?: string | null;
};

const MAX_ROLLUP_HOPS = 2;

export function rootRollupParentId<T extends RollupSession>(
  row: T,
  byId: Record<string, T | undefined>,
): string | null {
  const firstParentId = rollupParentIdOf(row);
  if (!firstParentId) return null;
  let parentId: string = firstParentId;
  const seen = new Set<string>([row._id, parentId]);
  for (let hop = 0; hop < MAX_ROLLUP_HOPS; hop++) {
    const parent: T | undefined = byId[parentId];
    const next: string | null = parent ? rollupParentIdOf(parent) : null;
    if (!next || seen.has(next)) break;
    seen.add(next);
    parentId = next;
  }
  return parentId;
}

export function resolveChildPromptForParent<T extends RollupSession>(
  parent: T,
  sessions: Record<string, T | undefined>,
  decisions: Record<string, any> | undefined,
  resolutions: Record<string, any> | undefined,
  now: number,
  meId?: string | null,
): ChildPromptInfo | null {
  if (
    parent.inbox_killed_at ||
    parent.inbox_dismissed_at ||
    parent.inbox_stashed_at
  ) {
    return null;
  }
  const pendingDecisions = decisions
    ? pendingDecisionConvIds(decisions as any, meId ?? null)
    : new Set<string>();
  for (const row of Object.values(sessions)) {
    if (!row || row._id === parent._id || row.inbox_killed_at) continue;
    if (rootRollupParentId(row, sessions) !== parent._id) continue;
    if (pendingDecisions.has(row._id)) {
      return {
        conversation_id: row._id,
        title: row.title?.trim() || null,
        kind: "decision",
      };
    }
    if (row.agent_status === "permission_blocked") {
      return {
        conversation_id: row._id,
        title: row.title?.trim() || null,
        kind: "permission",
      };
    }
    if (sessionHasOpenQuestion(row as any, (resolutions ?? {}) as any)) {
      return {
        conversation_id: row._id,
        title: row.title?.trim() || null,
        kind: "question",
      };
    }
  }
  if (parent.child_prompt && childAskingAt(parent, now)) {
    return parent.child_prompt;
  }
  return null;
}

export function childPromptSigForParent<T extends RollupSession>(
  state: {
    sessions: Record<string, T | undefined>;
    sessionDecisions?: Record<string, any>;
    questionResolutions?: Record<string, any>;
  },
  parentId: string,
  meId?: string | null,
): string {
  const parent = state.sessions[parentId];
  if (
    !parent ||
    parent.inbox_killed_at ||
    parent.inbox_dismissed_at ||
    parent.inbox_stashed_at
  ) {
    return "";
  }
  const pendingDecisions = state.sessionDecisions
    ? pendingDecisionConvIds(state.sessionDecisions as any, meId ?? null)
    : new Set<string>();
  for (const row of Object.values(state.sessions)) {
    if (!row || row._id === parentId || row.inbox_killed_at) continue;
    if (rootRollupParentId(row, state.sessions) !== parentId) continue;
    if (pendingDecisions.has(row._id)) {
      return `d:${row._id}:${row.title?.trim() ?? ""}`;
    }
    if (row.agent_status === "permission_blocked") {
      return `p:${row._id}:${row.title?.trim() ?? ""}`;
    }
    if (
      sessionHasOpenQuestion(
        row as any,
        (state.questionResolutions ?? {}) as any,
      )
    ) {
      return `q:${row._id}:${row.title?.trim() ?? ""}`;
    }
  }
  if (parent.child_prompt && parent.child_asking) {
    return `o:${parent.child_prompt.conversation_id}:${parent.child_prompt.kind}:${parent.child_prompt.title ?? ""}:${parent.child_asking_until ?? 0}`;
  }
  return "";
}

export type ChildPromptEntry = { prompt: ChildPromptInfo; expiresAt?: number };

export function buildChildPromptIndex<T extends RollupSession>(
  sessions: Record<string, T | undefined>,
  decisions: Record<string, any>,
  resolutions: Record<string, any>,
  viewer: string | null,
): Map<string, ChildPromptEntry> {
  const entries = new Map<string, ChildPromptEntry>();
  const pending = pendingDecisionConvIds(decisions, viewer);
  for (const row of Object.values(sessions)) {
    if (!row || row.inbox_killed_at) continue;
    const parentId = rootRollupParentId(row, sessions);
    const parent = parentId ? sessions[parentId] : undefined;
    if (
      !parentId ||
      !parent ||
      entries.has(parentId) ||
      parent.inbox_killed_at ||
      parent.inbox_dismissed_at ||
      parent.inbox_stashed_at
    )
      continue;
    const kind = pending.has(row._id)
      ? "decision"
      : row.agent_status === "permission_blocked"
        ? "permission"
        : sessionHasOpenQuestion(row as any, resolutions)
          ? "question"
          : undefined;
    if (kind)
      entries.set(parentId, {
        prompt: {
          conversation_id: row._id,
          title: row.title?.trim() || null,
          kind,
        },
      });
  }
  for (const parent of Object.values(sessions)) {
    if (
      !parent?.child_prompt ||
      !parent.child_asking ||
      entries.has(parent._id) ||
      parent.inbox_killed_at ||
      parent.inbox_dismissed_at ||
      parent.inbox_stashed_at
    )
      continue;
    entries.set(parent._id, {
      prompt: parent.child_prompt,
      expiresAt: parent.child_asking_until ?? undefined,
    });
  }
  return entries;
}

export function childPromptLabel(prompt: ChildPromptInfo): string {
  const name = prompt.title?.trim() || "Child agent";
  switch (prompt.kind) {
    case "permission":
      return `${name} needs permission`;
    case "question":
      return `${name} has a question`;
    case "decision":
      return `${name} needs a decision`;
  }
}

import type { SessionLaunchSnapshot } from "../../inbox-store";
import type { BucketAssignmentItem } from "../../slices/buckets-and-reads-slice";
import { moveProjectInLocks, moveProjectInGoals } from "../../initiative-slice";
import { rekeyReviewCommentsDraft } from "../../slices/comments-slice";
import type { Message } from "../../slices/messages-slice";
import { rekeyCachedMessages } from "../../store-eviction";
import { declareViewNav } from "../../view-nav";
import { modelOptionKey } from "@codecast/agent-clients/agentClients";
import { rekeyUndoIds } from "@platform/engine";

export function rekeyPending(
  pending: Record<string, any>,
  oldId: string,
  newId: string,
): void {
  for (const key of Object.keys(pending)) {
    const entry = pending[key];
    if (
      entry.type === "field" &&
      entry.value === oldId &&
      (key.endsWith(":bucket_id") || key.endsWith(":_postCreateBucketId"))
    ) {
      pending[key] = { ...entry, value: newId };
    }
    const newKey = key.replace(`:${oldId}`, `:${newId}`);
    if (newKey !== key) {
      pending[newKey] = pending[key];
      delete pending[key];
    }
  }

  if (oldId !== newId) moveProjectInLocks(pending, oldId, newId);
}

export function launchSnapshotFromRow(row: any): SessionLaunchSnapshot {
  return {
    agent_type: row?.agent_type,
    project_path: row?.project_path,
    git_root: row?.git_root,
    model: row?.model,
    effort: row?.effort,
    stable_mode: row?.stable_mode,
    stable_exclude: Array.isArray(row?.stable_exclude)
      ? [...row.stable_exclude]
      : undefined,
  };
}

function launchSnapshotsEqual(
  a: SessionLaunchSnapshot,
  b: SessionLaunchSnapshot,
): boolean {
  return (
    a.agent_type === b.agent_type &&
    a.project_path === b.project_path &&
    a.git_root === b.git_root &&
    a.model === b.model &&
    a.effort === b.effort &&
    a.stable_mode === b.stable_mode &&
    JSON.stringify(a.stable_exclude ?? []) ===
      JSON.stringify(b.stable_exclude ?? [])
  );
}

export function pendingLaunchReconfigure(row: any): Record<string, any> | null {
  const requested = row?._launchSnapshot as SessionLaunchSnapshot | undefined;
  if (!requested) return null;
  const latest = launchSnapshotFromRow(row);
  if (launchSnapshotsEqual(requested, latest)) return null;
  const agentType = latest.agent_type || requested.agent_type || "claude_code";
  const model = modelOptionKey(latest.model ?? undefined, agentType);
  return {
    agent_type: agentType,
    ...(latest.project_path !== undefined
      ? { project_path: latest.project_path }
      : {}),
    ...(latest.git_root !== undefined ? { git_root: latest.git_root } : {}),

    model,
    effort: latest.effort || "default",
    ...(latest.stable_mode ? { stable_mode: latest.stable_mode } : {}),
    ...(latest.stable_exclude?.length
      ? { stable_exclude: latest.stable_exclude }
      : {}),
  };
}

export function rekeyId(draft: any, oldId: string, newId: string) {
  if (oldId === newId) return;

  rekeyUndoIds(oldId, newId);
  if (draft.newSessionHolds?.[oldId]) {
    draft.newSessionHolds[newId] = draft.newSessionHolds[oldId];
    delete draft.newSessionHolds[oldId];
  }
  if (draft.sessions[oldId]) {
    draft.sessions[newId] = { ...draft.sessions[oldId], _id: newId };
    delete draft.sessions[oldId];
  }
  rekeyCachedMessages(draft, oldId, newId);
  if (draft.pendingMessages[oldId]) {
    const combined: Message[] = [
      ...(draft.pendingMessages[newId] ?? []),
      ...draft.pendingMessages[oldId],
    ];
    const merged = [
      ...new Map(
        combined.map((message) => [message._clientId || message._id, message]),
      ).values(),
    ];
    draft.pendingMessages[newId] = merged;
    delete draft.pendingMessages[oldId];
    const queued = merged
      .filter((message) => message._isLocalQueue)
      .sort((a, b) => (a._queuePosition ?? 0) - (b._queuePosition ?? 0))
      .map((message) => message.content ?? "");
    if (queued.length) draft.queuedMessages[newId] = queued;
    delete draft.queuedMessages[oldId];
  }
  if (draft.pagination[oldId]) {
    draft.pagination[newId] = draft.pagination[oldId];
    delete draft.pagination[oldId];
  }
  if (draft.drafts[oldId]) {
    draft.drafts[newId] = draft.drafts[oldId];
    delete draft.drafts[oldId];
  }
  if (draft.clientState.drafts?.[oldId]) {
    draft.clientState.drafts[newId] = draft.clientState.drafts[oldId];
    draft.clientState.drafts[oldId] = null;
  }
  rekeyReviewCommentsDraft(draft, oldId, newId);
  if (draft.conversations[oldId]) {
    draft.conversations[newId] = { ...draft.conversations[oldId], _id: newId };
    delete draft.conversations[oldId];
  }
  if (draft.currentSessionId === oldId) {
    declareViewNav("rekey");
    draft.currentSessionId = newId;
  }

  if (draft.clientState.current_conversation_id === oldId) {
    draft.clientState.current_conversation_id = newId;
  }
  if (draft.lastFocusedConversationId === oldId) {
    draft.lastFocusedConversationId = newId;
  }
  if (draft.currentConversation?.conversationId === oldId) {
    draft.currentConversation.conversationId = newId;
  }
  if (draft.sidePanelSessionId === oldId) {
    draft.sidePanelSessionId = newId;
  }

  for (const row of Object.values(
    draft.bucketAssignments || {},
  ) as BucketAssignmentItem[]) {
    if (row.conversation_id === oldId) row.conversation_id = newId;
    if (row.bucket_id === oldId) row.bucket_id = newId;
  }

  if (draft.initiatives) moveProjectInGoals(draft.initiatives, oldId, newId);
  if (draft.buckets[oldId]) {
    for (const row of [
      ...Object.values(draft.sessions),
      ...Object.values(draft.conversations),
    ] as any[]) {
      if (row._postCreateBucketId === oldId) row._postCreateBucketId = newId;
    }
  }

  for (const t of draft.tabs) {
    if (t.sessionId === oldId) t.sessionId = newId;
    if (t.path === `/inbox?s=${oldId}`) t.path = `/inbox?s=${newId}`;
    else if (t.path === `/conversation/${oldId}`)
      t.path = `/conversation/${newId}`;
    else if (
      t.path === `/chat/${oldId}` ||
      t.path.startsWith(`/chat/${oldId}?`)
    ) {
      t.path = `/chat/${newId}${t.path.slice(`/chat/${oldId}`.length)}`;
    }
  }

  if (Array.isArray(draft.optimisticForkChildren)) {
    for (const f of draft.optimisticForkChildren) {
      if (f._id === oldId) f._id = newId;
    }
  }

  if (draft.chatMessages) {
    for (const id in draft.chatMessages) {
      const row = draft.chatMessages[id];
      if (row.channel_id === oldId) row.channel_id = newId;
      if (row.thread_root_id === oldId) row.thread_root_id = newId;
    }
  }
  if (draft.chatReactions) {
    for (const id in draft.chatReactions) {
      if (draft.chatReactions[id].channel_id === oldId)
        draft.chatReactions[id].channel_id = newId;
    }
  }
  if (draft.chatReads) {
    for (const id in draft.chatReads) {
      if (draft.chatReads[id].channel_id === oldId)
        draft.chatReads[id].channel_id = newId;
    }
  }
}

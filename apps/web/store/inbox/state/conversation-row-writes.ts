import { isInboxRowField } from "@codecast/inbox/inboxFields";

export function patchConversationRows(
  draft: { sessions: any; conversations: any; feedConversations?: any },
  id: string,
  apply: (row: any) => void,
) {
  const session = draft.sessions[id];
  if (session) {
    const patch: Record<string, any> = {};
    apply(patch);
    for (const [k, v] of Object.entries(patch))
      if (isInboxRowField(k)) session[k] = v ?? null;
  }
  if (!draft.conversations[id]) draft.conversations[id] = { _id: id };
  apply(draft.conversations[id]);
  for (const rows of Object.values(draft.feedConversations ?? {}) as any[][]) {
    const row = rows?.find((c: any) => c?._id === id);
    if (row) apply(row);
  }
}

import { afterCommit } from "@platform/engine";
import { captureErrorViaSink } from "@platform/analytics/sink";
import type { GestureMessage } from "./gesture-bridge";
import { getStorePersistence } from "./store-persistence";
import type { InboxStoreState } from "./inbox-store";
import { dropCachedMessages } from "./store-eviction";

export function revokeCachedAccess(
  draft: InboxStoreState,
  dropRowFieldLocks: (draft: InboxStoreState, id: string) => void,
  ids: string[],
  ts: number,
  scope?: Extract<GestureMessage, { kind: "revoke" }>["scope"],
) {
  const messagesOnly = scope === "messages";
  const revoked = new Set(scope === "descendants" ? [] : ids);
  if (!messagesOnly) {
    const rows = { ...draft.sessions, ...draft.conversations };
    for (const [id, row] of Object.entries(rows)) {
      if (row.parent_message_uuid || !row.parent_conversation_id) continue;
      const parent = row.parent_conversation_id;
      const ancestor = rows[parent];
      if (
        ids.includes(parent) ||
        (!ancestor?.parent_message_uuid &&
          ancestor?.parent_conversation_id &&
          ids.includes(ancestor.parent_conversation_id))
      ) {
        revoked.add(id);
      }
    }
  }
  for (const id of revoked) {
    dropCachedMessages(draft, id);
    if (messagesOnly) {
      draft.conversations[id] = {
        ...draft.conversations[id],
        _id: id,
        content_access: "summary",
      };
      continue;
    }
    delete draft.sessions[id];
    delete draft.conversations[id];
    delete draft.pendingMessages[id];
    dropRowFieldLocks(draft, id);
    draft.pending[`sessions:${id}`] = {
      type: "exclude",
      ts,
      value: "access-denied",
    };
    draft.pending[`conversations:${id}`] = {
      type: "exclude",
      ts,
      value: "access-denied",
    };
  }
  if (revoked.size && draft.syncRole === "host") {
    afterCommit(() => {
      void getStorePersistence()
        .cacheStorage()
        .deleteConversationMessages([...revoked])
        .catch((error) => captureErrorViaSink(error));
    });
  }
}

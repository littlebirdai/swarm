import { buildChildPromptIndex } from "../lib/child-prompt";
import type { InboxSession, InboxStoreState } from "./inboxStore";
import { makeCollectionSig } from "./wakeSig";

const childAskSessionsSig = makeCollectionSig((row: InboxSession) =>
  JSON.stringify([
    row._id,
    row.title,
    row.agent_status,
    row.awaiting_input,
    row.auq_open,
    row.agent_type,
    row.pending_api_error_kind,
    row.is_unresponsive,
    row.inbox_killed_at,
    row.inbox_dismissed_at,
    row.inbox_stashed_at,
    row.child_prompt,
    row.child_asking,
    row.child_asking_until,
    row.parent_conversation_id,
    row.parent_message_uuid,
    row.spawned_by_conversation_id,
    row.agent_team_name,
    row.agent_name,
    row.is_subagent,
    row.is_workflow_sub,
    row.inbox_adopted_at,
    row.message_count,
  ]),
);
const childAskDecisionsSig = makeCollectionSig((row: any) =>
  JSON.stringify([
    row._id,
    row.conversation_id,
    row.status,
    row.blocking,
    row.stack_id,
    row.asked_user_ids,
    row.in_queue,
  ]),
);
const childAskResolutionsSig = makeCollectionSig((row: any) =>
  JSON.stringify([row._id, row.message_count]),
);
let childPrompts:
  | { key: string; index: ReturnType<typeof buildChildPromptIndex> }
  | undefined;

export function resetChildPromptIndex() {
  childPrompts = undefined;
}

export function childPromptIndex(
  state: Pick<
    InboxStoreState,
    "sessions" | "sessionDecisions" | "questionResolutions"
  >,
  viewer: string | null,
) {
  const key = [
    childAskSessionsSig(state.sessions),
    childAskDecisionsSig(state.sessionDecisions),
    childAskResolutionsSig(state.questionResolutions),
    viewer,
  ].join("\x1e");
  if (childPrompts?.key === key) return childPrompts.index;
  const index = buildChildPromptIndex(
    state.sessions,
    state.sessionDecisions,
    state.questionResolutions,
    viewer,
  );
  childPrompts = { key, index };
  return index;
}

export function createChildPromptSelector(cardId: string) {
  type Entry = ReturnType<ReturnType<typeof childPromptIndex>["get"]>;
  let last: Entry;
  let lastSignature: string | undefined;
  return (state: InboxStoreState): Entry => {
    const entry = childPromptIndex(state, state.currentUser?._id ?? null).get(
      cardId,
    );
    if (entry === last) return last;
    const signature = JSON.stringify(entry);
    if (signature !== lastSignature) {
      last = entry;
      lastSignature = signature;
    }
    return last;
  };
}

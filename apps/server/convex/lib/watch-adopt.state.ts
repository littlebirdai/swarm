import { ownedRuntimeHandle } from "@codecast/agent-clients/executionBinding";
import {
  deriveInitialWatchAdoptState,
  type WatchAdoptRecord,
} from "@codecast/sessions/watch-adopt-state";
import type { Doc } from "../_generated/dataModel";
import {
  executionBinding,
  executionHead,
  type DbCtx,
} from "./execution-binding.state";
import { isConversationExecutionStopped } from "./sessionStarts";

export function isReadyOwnedBinding(binding: Doc<"execution_bindings"> | null) {
  return (
    binding?.state === "ready" &&
    binding.actual_agent === binding.requested_agent &&
    !!ownedRuntimeHandle(
      binding.requested_agent,
      binding.transport,
      binding.handle,
    )
  );
}

export async function watchAdoptAuthority(
  ctx: DbCtx,
  conversation: Doc<"conversations">,
) {
  const head = await executionHead(ctx, conversation._id);
  const binding: Doc<"execution_bindings"> | null =
    head?.current_epoch === undefined
      ? null
      : await executionBinding(ctx, conversation._id, head.current_epoch);
  const closed = isConversationExecutionStopped(conversation);
  const adoptRecord: WatchAdoptRecord | undefined = conversation.watch_adopt;
  const state = deriveInitialWatchAdoptState({
    executionProtocolState:
      head?.protocol_state === "fenced" &&
      conversation.execution_protocol_state === "fenced"
        ? "fenced"
        : undefined,
    hasOwnedBinding: !closed && isReadyOwnedBinding(binding),
    adoptRecord,
  });
  return { head, binding, state, closed };
}

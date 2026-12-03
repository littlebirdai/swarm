import { isHostedAgentType } from "@codecast/agent-clients/agentClients";
import { ownedRuntimeHandle } from "@codecast/agent-clients/executionBinding";
import {
  canInjectRemoteInput,
  deriveInitialWatchAdoptState,
  type RemoteInputAdmission,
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
    hasOwnedBinding: isReadyOwnedBinding(binding),
    adoptRecord,
    closed,
  });
  return { head, binding, state, closed };
}

type WatchAdoptAuthority = Awaited<ReturnType<typeof watchAdoptAuthority>>;

function onFencedRail(
  head: WatchAdoptAuthority["head"],
  conversation: Doc<"conversations">,
) {
  return (
    head?.protocol_state === "fenced" &&
    conversation.execution_protocol_state === "fenced" &&
    (conversation.watch_adopt === undefined ||
      conversation.watch_adopt.phase === "owned")
  );
}

export async function remoteInputAdmission(
  ctx: DbCtx,
  conversation: Doc<"conversations">,
  authority?: WatchAdoptAuthority,
): Promise<RemoteInputAdmission> {
  if (isHostedAgentType(conversation.agent_type)) return { allowed: true };
  if (conversation.cloud_placement === "pending") return { allowed: true };
  const { head, state } =
    authority ?? (await watchAdoptAuthority(ctx, conversation));
  if (onFencedRail(head, conversation)) return { allowed: true };
  return canInjectRemoteInput(state);
}

export async function remoteInputFields(
  ctx: DbCtx,
  conversation: Doc<"conversations">,
) {
  const { allowed } = await remoteInputAdmission(ctx, conversation);
  return {
    can_tell: allowed,
    watch_only: !allowed,
    ...(conversation.execution_protocol_state
      ? { execution_protocol_state: conversation.execution_protocol_state }
      : {}),
    ...(conversation.watch_adopt?.phase
      ? { watch_adopt_phase: conversation.watch_adopt.phase }
      : {}),
  };
}

export async function adoptionRefusesRemoteInput(
  ctx: DbCtx,
  conversation: Doc<"conversations">,
) {
  return !(await remoteInputAdmission(ctx, conversation)).allowed;
}

export const WATCH_ONLY_ADOPT_FIRST =
  "WATCH_ONLY_ADOPT_FIRST: This session is watch-only. Adopt it first to restart, resume or change it.";

export const OWNED_RESTART_UNAVAILABLE =
  "OWNED_RESTART_UNAVAILABLE: This session's owned runtime cannot restart. Stop it and start a new session.";

export function requireOwnedSessionControl(conversation: {
  execution_protocol_state?: string;
}) {
  if (conversation.execution_protocol_state !== "fenced")
    throw new Error(WATCH_ONLY_ADOPT_FIRST);
}

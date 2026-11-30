import { STEER_BATON_CAPABILITY } from "@codecast/edge-contract";
import type { OwnedAgent } from "@codecast/agent-clients/executionBinding";
import type { Id } from "../_generated/dataModel";
import { type DbCtx, executionBinding } from "./execution-binding.state";

const agentLabels: Record<OwnedAgent, string> = {
  codex: "Codex",
  claude: "Claude Code",
};

export function unownedRuntimeError(agent: OwnedAgent): string {
  const label = agentLabels[agent];
  return `The daemon on this device no longer runs owned ${label} sessions, because the installed ${label} is not the version it supports. Messages to this session wait. Install the supported ${label} version, then restart the daemon to deliver them.`;
}

export async function flagUnownedBootSessions(
  ctx: DbCtx,
  userId: Id<"users">,
  ownerDeviceId: string,
  owned: readonly OwnedAgent[],
): Promise<void> {
  const heads = await (ctx.db as any)
    .query("conversation_execution_heads")
    .withIndex("by_owner_state", (q: any) =>
      q.eq("owner_user_id", userId).eq("protocol_state", "fenced"),
    )
    .collect();
  for (const head of heads) {
    const binding = await executionBinding(
      ctx,
      head.conversation_id,
      head.current_epoch,
    );
    if (
      binding?.owner_device_id !== ownerDeviceId ||
      !binding.required_capabilities.includes(STEER_BATON_CAPABILITY) ||
      !(binding.requested_agent in agentLabels)
    )
      continue;
    const agent = binding.requested_agent as OwnedAgent;
    const error = unownedRuntimeError(agent);
    const conversation = await ctx.db.get(head.conversation_id);
    if (!conversation) continue;
    if (!owned.includes(agent)) {
      if (!conversation.session_error)
        await ctx.db.patch(conversation._id, { session_error: error });
    } else if (conversation.session_error === error) {
      await ctx.db.patch(conversation._id, { session_error: undefined });
    }
  }
}

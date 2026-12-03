import { STEER_BATON_CAPABILITY } from "@codecast/edge-contract";
import type {
  OwnedAgent,
  OwnedAgentStatus,
} from "@codecast/agent-clients/executionBinding";
import type { Id } from "../_generated/dataModel";
import { type DbCtx, executionBinding } from "./execution-binding.state";

const agentLabels: Record<OwnedAgent, string> = {
  codex: "Codex",
  claude: "Claude Code",
  grok: "Grok",
  antigravity: "Antigravity",
};

const recoveries: Record<OwnedAgent, string> = {
  codex:
    "the Codex app-server did not start. Messages to this session wait. Fix the Codex install, then restart the daemon to deliver them.",
  claude:
    "the installed Claude Code is not a supported version. Messages to this session wait. Install a supported Claude Code version, then restart the daemon to deliver them.",
  grok: "the installed Grok is not a supported version. Messages to this session wait. Install a supported Grok version, then restart the daemon to deliver them.",
  antigravity:
    "the installed Antigravity is not a supported version. Messages to this session wait. Install a supported Antigravity version, then restart the daemon to deliver them.",
};

export function unownedRuntimeError(agent: OwnedAgent): string {
  return `The daemon on this device no longer runs owned ${agentLabels[agent]} sessions, because ${recoveries[agent]}`;
}

export async function flagUnownedBootSessions(
  ctx: DbCtx,
  userId: Id<"users">,
  ownerDeviceId: string,
  daemonBootId: string,
  statuses: readonly OwnedAgentStatus[],
): Promise<void> {
  const heads = await (ctx.db as any)
    .query("conversation_execution_heads")
    .withIndex("by_owner_state_idle", (q: any) =>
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
      (binding.state === "ready" && binding.daemon_boot_id === daemonBootId) ||
      !binding.required_capabilities.includes(STEER_BATON_CAPABILITY) ||
      !(binding.requested_agent in agentLabels)
    )
      continue;
    const agent = binding.requested_agent as OwnedAgent;
    const status = statuses.find((entry) => entry.agent === agent)?.status;
    if (status === "probing" || status === undefined) continue;
    const baseError = unownedRuntimeError(agent);
    const retryError = `${baseError} The daemon retries the version check.`;
    const error = status === "failed" ? retryError : baseError;
    const conversation = await ctx.db.get(head.conversation_id);
    if (!conversation) continue;
    const retired =
      conversation.status === "completed" ||
      conversation.inbox_killed_at !== undefined;
    if (status !== "owned" && !retired) {
      if (!conversation.session_error)
        await ctx.db.patch(conversation._id, { session_error: error });
    } else if (
      conversation.session_error === baseError ||
      conversation.session_error === retryError
    ) {
      await ctx.db.patch(conversation._id, { session_error: undefined });
    }
  }
}

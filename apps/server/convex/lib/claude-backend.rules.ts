import type { Doc } from "../_generated/dataModel";

export function claudeBackendFact(
  conv: Pick<
    Doc<"conversations">,
    "_id" | "agent_type" | "execution_protocol_state"
  >,
  sdkBackendConvIds: ReadonlySet<string>,
): "sdk" | null {
  if (sdkBackendConvIds.has(conv._id.toString())) return "sdk";
  const claude = (conv.agent_type ?? "claude_code") === "claude_code";
  return claude && conv.execution_protocol_state === "fenced" ? "sdk" : null;
}

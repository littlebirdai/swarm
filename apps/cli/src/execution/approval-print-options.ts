import { approvalToolFence } from "../launchCommand.js";
import type { AgentClientId } from "@codecast/agent-clients/agentClients";
import type { resolveAgentLaunch } from "@codecast/agents/agentDefinitions";
import type { definitionLaunchFlags } from "../agentLaunch";
import type { ExecFlags } from "../execCommand";
import type { PrintLaunch } from "./approval-print-client";

export function approvedPrintLaunch(
  agent: AgentClientId,
  {
    prompt,
    flags,
    childSessionId,
    model,
    effort,
    resolved,
    defFlags,
    appendParts,
  }: {
    prompt: string;
    flags: ExecFlags;
    childSessionId?: string;
    model?: string;
    effort?: string;
    resolved: ReturnType<typeof resolveAgentLaunch>;
    defFlags: ReturnType<typeof definitionLaunchFlags> | undefined;
    appendParts: string[];
  },
): PrintLaunch | undefined {
  if (agent !== "claude" && agent !== "codex" && agent !== "grok") return;
  const common = {
    prompt,
    unattended: process.env.CODECAST_UNATTENDED === "1",
    outputFormat: flags.outputFormat,
    model,
    effort,
    appendSystemPrompt: appendParts.join("\n\n") || undefined,
    toolFence: approvalToolFence(resolved.tools),
  };
  if (agent === "codex" || agent === "grok") {
    if (flags.continueLast && !flags.resumeId)
      throw new Error(
        `Use --resume with a session ID for managed ${agent} print.`,
      );
    return { agent, input: { ...common, sessionId: flags.resumeId } };
  }
  return {
    agent,
    input: {
      ...common,
      sessionId: flags.resumeId ?? childSessionId!,
      resume: flags.resumeId !== undefined,
      maxTurns: flags.maxTurns,
      systemPrompt: flags.systemPrompt ?? defFlags?.systemPrompt,
      jsonSchema: flags.jsonSchema,
      disallowedTools:
        defFlags?.args[0] === "--disallowedTools"
          ? defFlags.args.slice(1)
          : undefined,
    },
  };
}

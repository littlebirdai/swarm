import type { AppServerPromptDetails } from "@codecast/provider-adapter";
import type { SyncService } from "../syncService.js";
import { decideClaudePrompt } from "./approval-decision-client.js";

const ACP_TOOL_NAMES: Readonly<Record<string, string>> = {
  execute: "Bash",
  edit: "Edit",
  read: "Read",
};

function inputRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function acpPromptAsToolCall(
  prompt: AppServerPromptDetails,
): AppServerPromptDetails {
  const kind = prompt.params.kind;
  return {
    ...prompt,
    method:
      (typeof kind === "string" ? ACP_TOOL_NAMES[kind] : undefined) ??
      "Unclassified",
    params: inputRecord(prompt.params.rawInput),
  };
}

export function decideAcpPrompt(
  sync: SyncService,
  prompt: AppServerPromptDetails,
  address: Parameters<typeof decideClaudePrompt>[2],
  workspace: Parameters<typeof decideClaudePrompt>[3],
) {
  return decideClaudePrompt(
    sync,
    acpPromptAsToolCall(prompt),
    address,
    workspace,
  );
}

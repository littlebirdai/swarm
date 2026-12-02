import type {
  DefinitionPolicy,
  OwnedAgent,
  StructuredFailure,
} from "@codecast/agent-clients/executionBinding";
import {
  SAFE_MODE_DENY_RULES,
  SAFE_MODE_DISALLOWED_TOOLS,
  SAFE_MODE_MANDATE,
} from "../agentLaunch.js";
import { ownedFailureCode, ownedLabel, type OwnedStart } from "./driver.js";
import type { EnsureBindingRequest } from "./types.js";

export type DefinitionSupport = {
  readonly tools: boolean;
  readonly scopedTools: boolean;
  readonly disallowedTools: boolean;
  readonly systemPrompt: boolean;
  readonly readOnly: boolean;
};

export const ACP_SUPPORT: DefinitionSupport = {
  tools: false,
  scopedTools: false,
  disallowedTools: false,
  systemPrompt: false,
  readOnly: false,
};

export const CODEX_SUPPORT: DefinitionSupport = {
  tools: false,
  scopedTools: false,
  disallowedTools: false,
  systemPrompt: true,
  readOnly: true,
};

export const CLAUDE_SUPPORT: DefinitionSupport = {
  tools: true,
  scopedTools: false,
  disallowedTools: true,
  systemPrompt: true,
  readOnly: true,
};

export const CLAUDE_PLAN_EXIT_TOOL = "ExitPlanMode";

function unsupportedFields(
  definition: DefinitionPolicy | undefined,
  support: DefinitionSupport,
): string[] {
  if (!definition) return [];
  return [
    ...(definition.tools?.length && !support.tools ? ["tool allowlist"] : []),
    ...(support.tools &&
    !support.scopedTools &&
    definition.tools?.some((rule) => rule.includes("("))
      ? ["scoped tool allowlist rules"]
      : []),
    ...(definition.disallowedTools?.length && !support.disallowedTools
      ? ["tool denylist"]
      : []),
    ...(definition.systemPrompt && !support.systemPrompt
      ? ["system prompt"]
      : []),
    ...(definition.mode === "propose" && !support.readOnly
      ? ["read-only mode"]
      : []),
  ];
}

export function definitionRestrictionFailure(
  agent: OwnedAgent,
  definition: DefinitionPolicy | undefined,
  support: DefinitionSupport,
): StructuredFailure | undefined {
  const fields = unsupportedFields(definition, support);
  if (fields.length === 0) return undefined;
  return {
    code: ownedFailureCode(agent, "RESTRICTION_UNSUPPORTED"),
    message: `${ownedLabel(agent)} cannot enforce the agent definition's ${fields.join(", ")}, so the session did not start`,
    retryable: false,
    details: { unsupported: fields.join(",") },
  };
}

export function refusedStart(
  agent: OwnedAgent,
  request: EnsureBindingRequest,
  support: DefinitionSupport,
): OwnedStart | undefined {
  const failure = definitionRestrictionFailure(
    agent,
    request.configuration.definition,
    support,
  );
  return failure
    ? { result: { state: "failed-before-effect", failure } }
    : undefined;
}

export function assertDefinitionEnforceable(
  agent: OwnedAgent,
  request: EnsureBindingRequest,
  support: DefinitionSupport,
): void {
  const failure = definitionRestrictionFailure(
    agent,
    request.configuration.definition,
    support,
  );
  if (failure) throw new Error(`${failure.code}: ${failure.message}`);
}

function joinPrompts(
  ...parts: readonly (string | undefined)[]
): string | undefined {
  const text = parts.filter((part) => part?.trim()).join("\n\n");
  return text || undefined;
}

export function definitionPrompts(definition: DefinitionPolicy | undefined): {
  systemPrompt?: string;
  appendSystemPrompt?: string;
} {
  const replace = definition?.promptMode === "replace";
  const systemPrompt = replace ? definition?.systemPrompt : undefined;
  const appendSystemPrompt = joinPrompts(
    replace ? undefined : definition?.systemPrompt,
    definition?.mode === "propose" ? SAFE_MODE_MANDATE : undefined,
  );
  return {
    ...(systemPrompt ? { systemPrompt } : {}),
    ...(appendSystemPrompt ? { appendSystemPrompt } : {}),
  };
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function toolName(rule: string): string {
  const open = rule.indexOf("(");
  return (open < 0 ? rule : rule.slice(0, open)).trim();
}

export function claudeDefinitionOptions(
  definition: DefinitionPolicy | undefined,
): Record<string, string | string[]> {
  if (!definition) return {};
  const readOnly = definition.mode === "propose";
  const tools = definition.tools?.length ? definition.tools : undefined;
  const disallowed = unique([
    ...(definition.disallowedTools ?? []),
    ...(readOnly
      ? [
          ...SAFE_MODE_DISALLOWED_TOOLS,
          ...SAFE_MODE_DENY_RULES,
          CLAUDE_PLAN_EXIT_TOOL,
        ]
      : []),
  ]);
  return {
    ...(readOnly ? { permissionMode: "plan" } : {}),
    ...(tools ? { tools: unique(tools.map(toolName)) } : {}),
    ...(disallowed.length ? { disallowedTools: disallowed } : {}),
    ...definitionPrompts(definition),
  };
}

export function codexDefinitionSettings(
  definition: DefinitionPolicy | undefined,
  developerInstructions: string | undefined,
): Record<string, string> {
  const { systemPrompt, appendSystemPrompt } = definitionPrompts(definition);
  const developer = joinPrompts(developerInstructions, appendSystemPrompt);
  return {
    ...(definition?.mode === "propose"
      ? { sandbox: "read-only", approvalPolicy: "never" }
      : {}),
    ...(systemPrompt ? { baseInstructions: systemPrompt } : {}),
    ...(developer ? { developerInstructions: developer } : {}),
  };
}

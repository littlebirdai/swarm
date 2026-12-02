import type {
  AgentClientId,
  AgentExecutionTransport,
} from "@codecast/agent-clients/agentClients";

/** The first protocol version whose delivery side effects require a server permit. */
export const FENCED_EXECUTION_PROTOCOL_VERSION = 1 as const;

export const FENCED_RUNTIME_CAPABILITIES = [
  "single-flight-binding",
  "delivery-permit-v1",
  "strict-agent-routing",
  "runtime-inspection-v1",
] as const;

export type RuntimeCapability =
  | (typeof FENCED_RUNTIME_CAPABILITIES)[number]
  | "steer-baton-v1";
export type RuntimeTransport = AgentExecutionTransport;

export const OWNED_RUNTIMES = {
  codex: { transport: "app-server", checkpointPrefix: "owned-codex-v1:" },
  claude: { transport: "sdk", checkpointPrefix: "owned-claude-v1:" },
  grok: { transport: "acp", checkpointPrefix: "owned-grok-v1:" },
  antigravity: { transport: "acp", checkpointPrefix: "owned-antigravity-v1:" },
} as const satisfies Record<
  string,
  { transport: RuntimeTransport; checkpointPrefix: string }
>;

export type OwnedAgent = keyof typeof OWNED_RUNTIMES;
export type OwnedAgentStatus = {
  agent: OwnedAgent;
  status: "probing" | "owned" | "unsupported" | "failed";
  message?: string;
};

export const OWNED_AGENTS = Object.keys(OWNED_RUNTIMES) as OwnedAgent[];

export function isOwnedAgent(agent: string): agent is OwnedAgent {
  return Object.prototype.hasOwnProperty.call(OWNED_RUNTIMES, agent);
}

export function ownedRuntimeTarget(
  agent: string,
  transport: string,
): OwnedAgent | undefined {
  return isOwnedAgent(agent) && OWNED_RUNTIMES[agent].transport === transport
    ? agent
    : undefined;
}

export function ownedRuntimeHandle(
  agent: string,
  transport: string,
  handle: string | undefined,
): OwnedAgent | undefined {
  const owned = ownedRuntimeTarget(agent, transport);
  return owned && handle?.startsWith(OWNED_RUNTIMES[owned].checkpointPrefix)
    ? owned
    : undefined;
}

export function normalizedOwnedAgents(
  agents: readonly string[] | undefined,
): OwnedAgent[] {
  return OWNED_AGENTS.filter((agent) => agents?.includes(agent));
}

export const WORKTREE_NAME_PATTERN = /^[A-Za-z0-9._-]+$/u;

export function isValidWorktreeName(name: string): boolean {
  return (
    name.length > 0 &&
    name !== "." &&
    !name.startsWith("-") &&
    !name.endsWith(".") &&
    !name.endsWith(".lock") &&
    !name.includes("..") &&
    WORKTREE_NAME_PATTERN.test(name)
  );
}

export interface IsolationSpec {
  sandbox?: "read-only" | "workspace-write" | "danger-full-access";
  isolated?: boolean;
  worktreeName?: string;
  ccAccount?: string;
  codexAccount?: string;
  stableMode?: string;
  stableExclude?: string[];
}

/** Immutable delivery target. Changing any field requires a successor epoch. */
export interface ExecutionTargetSpec {
  conversationId: string;
  epoch: number;
  requestedAgent: AgentClientId;
  transport: RuntimeTransport;
  projectPath: string;
  isolation?: IsolationSpec;
}

export interface DefinitionPolicy {
  tools?: string[];
  disallowedTools?: string[];
  systemPrompt?: string;
  promptMode?: "append" | "replace";
  mode?: "apply" | "propose";
}

/** Immutable within an epoch in protocol v1. */
export interface RuntimeConfiguration {
  revision: number;
  model?: string;
  effort?: string;
  definition?: DefinitionPolicy;
}

export interface StructuredFailure {
  code: string;
  message: string;
  retryable?: boolean;
  details?: Record<string, string | number | boolean | null>;
}

export type CodexLaunchFacts = {
  multi_agent: boolean;
  view_image: boolean;
  mcp_enabled: string[];
};

export interface ReadyBinding {
  conversationId: string;
  epoch: number;
  requestedAgent: AgentClientId;
  actualAgent: AgentClientId;
  transport: RuntimeTransport;
  handle: string;
  ownerDeviceId: string;
  daemonBootId: string;
  runtimeId: string;
  operationId: string;
  appliedConfigurationRevision: number;
  protocolVersion: number;
  capabilities: readonly RuntimeCapability[];
  launch?: CodexLaunchFacts;
}

export interface DeliveryPermit {
  messageId: string;
  deliveryId: string;
  conversationSequence: string;
  attemptId: string;
  conversationId: string;
  executionEpoch: number;
  configurationRevision: number;
  ownerDeviceId: string;
  daemonBootId: string;
  runtimeId: string;
}

export interface StartedDeliveryPermitWire extends DeliveryPermit {
  state: "delivery-started";
}

declare const startedDeliveryPermitBrand: unique symbol;

/** Only {@link parseStartedDeliveryPermit} can brand an untrusted wire value. */
export type StartedDeliveryPermit = StartedDeliveryPermitWire & {
  readonly [startedDeliveryPermitBrand]: true;
};

export type DeliveryInput =
  | { type: "text"; text: string }
  | { type: "local-image"; path: string };

export interface Delivery {
  messageId: string;
  deliveryId: string;
  conversationSequence: string;
  input: readonly DeliveryInput[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireNonEmptyString(
  value: Record<string, unknown>,
  field: string,
): string {
  const candidate = value[field];
  if (typeof candidate !== "string" || candidate.length === 0) {
    throw new TypeError(
      `Invalid started delivery permit: ${field} must be a non-empty string`,
    );
  }
  return candidate;
}

function requirePositiveInteger(
  value: Record<string, unknown>,
  field: string,
): number {
  const candidate = value[field];
  if (!Number.isSafeInteger(candidate) || (candidate as number) < 1) {
    throw new TypeError(
      `Invalid started delivery permit: ${field} must be a positive integer`,
    );
  }
  return candidate as number;
}

function requireCanonicalAgent(
  value: Record<string, unknown>,
  field: string,
): AgentClientId {
  const candidate = requireNonEmptyString(value, field);
  if (
    ![
      "claude",
      "codex",
      "cursor",
      "gemini",
      "opencode",
      "pi",
      "grok",
      "muse",
      "antigravity",
    ].includes(candidate)
  ) {
    throw new TypeError(
      `Invalid ready binding: ${field} is not a canonical agent id`,
    );
  }
  return candidate as AgentClientId;
}

function requireRuntimeTransport(
  value: Record<string, unknown>,
  field: string,
): RuntimeTransport {
  const candidate = requireNonEmptyString(value, field);
  if (!["tmux", "app-server", "sdk", "acp", "external"].includes(candidate)) {
    throw new TypeError(
      `Invalid ready binding: ${field} is not a runtime transport`,
    );
  }
  return candidate as RuntimeTransport;
}

function requireCapabilities(
  value: Record<string, unknown>,
  field: string,
): RuntimeCapability[] {
  const candidate = value[field];
  if (
    !Array.isArray(candidate) ||
    candidate.some((item) => typeof item !== "string")
  ) {
    throw new TypeError(`Invalid ready binding: ${field} must be an array`);
  }
  const normalized = [...new Set(candidate)].sort();
  const base = normalized.filter(
    (capability) => capability !== "steer-baton-v1",
  );
  const required = [...FENCED_RUNTIME_CAPABILITIES].sort();
  if (
    base.length !== required.length ||
    base.some((capability, index) => capability !== required[index])
  ) {
    throw new TypeError(
      "Invalid ready binding: capabilities do not exactly match protocol v1",
    );
  }
  return normalized as RuntimeCapability[];
}

function parseCodexLaunchFacts(value: unknown): CodexLaunchFacts | undefined {
  if (value === undefined) return;
  if (
    !isRecord(value) ||
    typeof value.multi_agent !== "boolean" ||
    typeof value.view_image !== "boolean" ||
    !Array.isArray(value.mcp_enabled) ||
    !value.mcp_enabled.every((entry) => typeof entry === "string")
  )
    throw new TypeError("Invalid ready binding: invalid launch facts");
  return {
    multi_agent: value.multi_agent,
    view_image: value.view_image,
    mcp_enabled: value.mcp_enabled,
  };
}

/** Strictly parse the only server shape that can authorize a runtime effect. */
export function parseReadyBinding(value: unknown): ReadyBinding {
  if (!isRecord(value))
    throw new TypeError("Invalid ready binding: expected an object");
  const requestedAgent = requireCanonicalAgent(value, "requestedAgent");
  const actualAgent = requireCanonicalAgent(value, "actualAgent");
  if (requestedAgent !== actualAgent) {
    throw new TypeError(
      "Invalid ready binding: actualAgent must equal requestedAgent",
    );
  }
  const protocolVersion = requirePositiveInteger(value, "protocolVersion");
  if (protocolVersion !== FENCED_EXECUTION_PROTOCOL_VERSION) {
    throw new TypeError(
      `Invalid ready binding: unsupported protocol ${protocolVersion}`,
    );
  }
  return {
    conversationId: requireNonEmptyString(value, "conversationId"),
    epoch: requirePositiveInteger(value, "epoch"),
    requestedAgent,
    actualAgent,
    transport: requireRuntimeTransport(value, "transport"),
    handle: requireNonEmptyString(value, "handle"),
    ownerDeviceId: requireNonEmptyString(value, "ownerDeviceId"),
    daemonBootId: requireNonEmptyString(value, "daemonBootId"),
    runtimeId: requireNonEmptyString(value, "runtimeId"),
    operationId: requireNonEmptyString(value, "operationId"),
    appliedConfigurationRevision: requirePositiveInteger(
      value,
      "appliedConfigurationRevision",
    ),
    protocolVersion,
    capabilities: requireCapabilities(value, "capabilities"),
    ...(value.launch !== undefined && {
      launch: parseCodexLaunchFacts(value.launch),
    }),
  };
}

/**
 * Validate and brand the exact response returned by the future Convex
 * `startDelivery` mutation. A claimed or hand-built object is not sufficient to
 * authorize an external effect.
 */
export function parseStartedDeliveryPermit(
  value: unknown,
): StartedDeliveryPermit {
  if (!isRecord(value) || value.state !== "delivery-started") {
    throw new TypeError(
      "Invalid started delivery permit: state must be delivery-started",
    );
  }

  const permit: StartedDeliveryPermitWire = {
    state: "delivery-started",
    messageId: requireNonEmptyString(value, "messageId"),
    deliveryId: requireNonEmptyString(value, "deliveryId"),
    conversationSequence: requireNonEmptyString(value, "conversationSequence"),
    attemptId: requireNonEmptyString(value, "attemptId"),
    conversationId: requireNonEmptyString(value, "conversationId"),
    executionEpoch: requirePositiveInteger(value, "executionEpoch"),
    configurationRevision: requirePositiveInteger(
      value,
      "configurationRevision",
    ),
    ownerDeviceId: requireNonEmptyString(value, "ownerDeviceId"),
    daemonBootId: requireNonEmptyString(value, "daemonBootId"),
    runtimeId: requireNonEmptyString(value, "runtimeId"),
  };

  return permit as StartedDeliveryPermit;
}

export function readyBindingMatchesPermit(
  binding: ReadyBinding,
  permit: StartedDeliveryPermit,
): boolean {
  return (
    binding.conversationId === permit.conversationId &&
    binding.epoch === permit.executionEpoch &&
    binding.ownerDeviceId === permit.ownerDeviceId &&
    binding.daemonBootId === permit.daemonBootId &&
    binding.runtimeId === permit.runtimeId &&
    binding.appliedConfigurationRevision === permit.configurationRevision &&
    binding.requestedAgent === binding.actualAgent
  );
}

export function deliveryMatchesPermit(
  delivery: Delivery,
  permit: StartedDeliveryPermit,
): boolean {
  return (
    delivery.messageId === permit.messageId &&
    delivery.deliveryId === permit.deliveryId &&
    delivery.conversationSequence === permit.conversationSequence
  );
}

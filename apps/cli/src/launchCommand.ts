// Fresh-session launch command construction, pulled out of the daemon's start
// path so it is unit-testable per client. The binary itself is a registry lookup
// (AGENT_CLIENTS[agentType].binary); this module owns the ARG list and the one
// place the daemon reads a client's configured base args.
//
// buildLaunchArgs is pure: it takes the already-resolved flag strings (permission
// flags, default-param flags, model alias, effort) and returns the raw arg list
// plus whether the daemon should fire the one-time "codex is running in full-access
// mode" notification. getPermissionFlags / getDefaultParamFlags live here so the
// TUI launch path and `cast exec` (print mode) share one mapping.
import {
  AGENT_CLIENTS,
  findModelOption,
  type AgentClientId,
  localAgentClient,
} from "@codecast/agent-clients/agentClients";
import {
  CLAUDE_EFFORT_LEVELS,
  CODEX_EFFORT_LEVELS,
  GROK_EFFORT_LEVELS,
  MUSE_EFFORT_LEVELS,
  ANTIGRAVITY_EFFORT_LEVELS,
  PI_EFFORT_LEVELS,
} from "@codecast/agent-clients/modelOptions";
import { cloudAgentModel } from "@codecast/agent-clients/cloudAgents";
import { getAgentArgs, type Config } from "./config/types.js";
import { stableClaudeBinary } from "./stableClaudeBinary.js";
import { shellArg } from "./shellQuote.js";
import type {
  ApprovalPolicy,
  SandboxMode,
  ThreadStartParams,
} from "./codex-app-server.js";

const forbidden: Partial<Record<AgentClientId, readonly string[]>> = {
  claude: [
    "--dangerously-skip-permissions",
    "--allow-dangerously-skip-permissions",
    "--permission-mode",
    "--permission-prompt-tool",
    "--setting-sources",
    "--settings",
    "--bare",
    "--allowedTools",
    "--allowed-tools",
  ],
  codex: [
    "--dangerously-bypass-approvals-and-sandbox",
    "--yolo",
    "--full-auto",
    "-a",
    "--ask-for-approval",
    "-s",
    "--sandbox",
    "-c",
    "--config",
    "-p",
    "--profile",
    "--approve-for-me",
    "--search",
    "--enable",
    "--disable",
  ],
  grok: ["--always-approve", "--permission-mode"],
  cursor: ["--force", "-f", "--yolo"],
  gemini: ["--yolo", "-y", "--approval-mode"],
  opencode: ["--auto"],
  muse: ["--yolo", "--disable-approval", "--approval-mode"],
  antigravity: ["--dangerously-skip-permissions", "--mode"],
};

export function assertApprovalLaunchFlags(
  agent: AgentClientId,
  args: readonly string[],
  source: string,
) {
  for (const arg of args) {
    if (arg === "--") break;
    const flag = forbidden[agent]?.find(
      (blocked) =>
        arg === blocked ||
        arg.startsWith(`${blocked}=`) ||
        (blocked.length === 2 &&
          arg.startsWith(blocked) &&
          !arg.startsWith("--")),
    );
    if (flag)
      throw new Error(
        `${flag} in ${source} is not allowed under the approval policy.`,
      );
  }
}

export function blankCodexRecoveryParams(
  data: {
    conversation: {
      agent_type?: string;
      model?: string | null;
      effort?: string;
      message_count?: number;
    };
    messages: unknown[];
  },
  cwd: string | null,
  permissions: { approvalPolicy: ApprovalPolicy; sandbox: SandboxMode },
): ThreadStartParams | null {
  if (
    data.conversation.agent_type !== "codex" ||
    data.messages.length > 0 ||
    (data.conversation.message_count ?? 0) > 0 ||
    !cwd
  )
    return null;
  const { model, effort } = data.conversation;
  return {
    cwd,
    approvalPolicy: permissions.approvalPolicy,
    sandbox: permissions.sandbox,
    ...(model
      ? { model: findModelOption("codex", model)?.cliAlias ?? model }
      : {}),
    ...(effort && (CODEX_EFFORT_LEVELS as readonly string[]).includes(effort)
      ? { config: { model_reasoning_effort: effort } }
      : {}),
  };
}

function codexPermissionArgs(
  args: readonly string[],
): Array<[string, string | undefined]> {
  const options: Array<[string, string | undefined]> = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") break;
    const parts = arg.split("=", 2);
    let flag = parts[0]!;
    let inline: string | undefined = parts[1];
    if (/^-[sa]/.test(arg)) {
      flag = arg.slice(0, 2);
      inline = arg.length > 2 ? arg.slice(2).replace(/^=/, "") : undefined;
    }
    if (
      flag === "--sandbox" ||
      flag === "-s" ||
      flag === "--ask-for-approval" ||
      flag === "-a"
    ) {
      options.push([
        flag,
        inline ?? (args[i + 1] === "--" ? undefined : args[++i]),
      ]);
    } else if (
      arg === "--dangerously-bypass-approvals-and-sandbox" ||
      arg === "--yolo" ||
      arg === "--full-auto"
    ) {
      options.push([arg, undefined]);
    }
  }
  return options;
}

export function codexPermissionsFromArgs(args: readonly string[]): {
  sandbox: SandboxMode;
  approvalPolicy: ApprovalPolicy;
} {
  let sandbox: SandboxMode = "workspace-write";
  let approvalPolicy: ApprovalPolicy = "on-request";
  for (const [flag, value] of codexPermissionArgs(args)) {
    if (
      flag === "--dangerously-bypass-approvals-and-sandbox" ||
      flag === "--yolo"
    ) {
      sandbox = "danger-full-access";
      approvalPolicy = "never";
    } else if (flag === "--full-auto") {
      sandbox = "workspace-write";
      approvalPolicy = "on-request";
    } else if (flag === "--sandbox" || flag === "-s") {
      if (
        value === "read-only" ||
        value === "workspace-write" ||
        value === "danger-full-access"
      )
        sandbox = value;
    } else if (flag === "--ask-for-approval" || flag === "-a") {
      if (
        value === "untrusted" ||
        value === "on-failure" ||
        value === "on-request" ||
        value === "never"
      )
        approvalPolicy = value;
    }
  }
  return { sandbox, approvalPolicy };
}

/**
 * The single seam for reading a client's user-configured base launch args.
 * Delegates to the agent_args map accessor (ct-39076), which falls back to the
 * legacy claude_args/codex_args fields; an explicit "" in the map wins. Clients
 * with no configured args get "".
 * NOTE: parameter order is (agentType, config) here but (config, clientId) on
 * getAgentArgs — keep the delegation as the only crossing point.
 */
export function getConfiguredAgentArgs(
  agentType: AgentClientId,
  config: Config | null | undefined,
): string {
  return getAgentArgs(config, agentType) ?? "";
}

function splitFlags(flags: string | null | undefined): string[] {
  return flags ? flags.split(/\s+/).filter(Boolean) : [];
}

export function claudePermissionFlagsFor(
  _mode: string | null | undefined,
  config?: Config | null,
): string | null {
  return getPermissionFlags("claude", config);
}

export function getPermissionFlags(
  agentType: AgentClientId,
  config?: Config | null,
): string | null {
  const configured = getAgentArgs(config, agentType) ?? "";
  assertApprovalLaunchFlags(
    agentType,
    splitFlags(configured),
    `agent_args.${agentType}`,
  );
  return agentType === "claude" ? "--permission-mode default" : null;
}

/** Extra `--flag value` pairs from config.agent_default_params. */
export function getDefaultParamFlags(
  agentType: AgentClientId,
  config?: Config | null,
): string | null {
  const params = config?.agent_default_params?.[agentType];
  if (!params || Object.keys(params).length === 0) return null;
  return Object.entries(params)
    .map(([k, v]) => `--${k} ${v}`)
    .join(" ");
}

export function permissionFlagsForMode(
  agentType: AgentClientId,
  mode: string,
  configuredArgs: string,
): string | null {
  assertApprovalLaunchFlags(
    agentType,
    splitFlags(configuredArgs),
    `agent_args.${agentType}`,
  );
  if (mode.trim() !== "default") {
    throw new Error(
      "--permission-mode in cast exec arguments is not allowed under the approval policy.",
    );
  }
  return agentType === "claude" ? "--permission-mode default" : null;
}

/** Picker key (`opus`) or raw id → the launch-flag value. `default` omits the flag. */
export function resolvePrintModelAlias(
  agentType: AgentClientId,
  model: string | undefined,
): string | undefined {
  if (!model || model === "default") return undefined;
  const opt = findModelOption(agentType, model);
  if (opt) return opt.cliAlias;
  return model;
}

export interface LaunchArgsInput {
  agentType: AgentClientId;
  /** From getConfiguredAgentArgs — the client's configured base args. */
  configuredArgs: string;
  /** From getPermissionFlags(agentType, config). */
  permFlags: string | null;
  /** From getDefaultParamFlags(agentType, config). */
  defaultFlags: string | null;
  /** requestedModelOpt?.cliAlias for the per-session model choice. */
  modelAlias?: string;
  /** The per-session effort choice, unvalidated (validated here per client). */
  requestedEffort?: string;
  /** The pre-assigned claude session id (claude only), if any. */
  assignedClaudeSessionId?: string | null;
  /** config.agent_permission_modes?.codex is set — suppresses the bypass notice. */
  hasCodexPermissionMode?: boolean;
}

export interface LaunchArgsResult {
  binaryArgs: string[];
  /** True when codex is defaulting to full-access with no explicit config — the
   *  daemon fires the one-time notification. */
  notifyCodexBypass: boolean;
}

/**
 * Build the raw binary args for a fresh launch, per client. Byte-identical to the
 * old inline if/else chain: codex and claude fold in configured args + permission
 * flags (claude also `--session-id`); default-param flags apply to all; model /
 * effort append last so the per-session choice wins. cursor/gemini contribute no
 * args today. The daemon sanitizes the result (sanitizeBinaryArgs) afterward.
 */
export function buildLaunchArgs(input: LaunchArgsInput): LaunchArgsResult {
  const { agentType, configuredArgs, defaultFlags } = input;
  const configured = splitFlags(configuredArgs);
  const params = splitFlags(defaultFlags);
  assertApprovalLaunchFlags(agentType, configured, `agent_args.${agentType}`);
  assertApprovalLaunchFlags(
    agentType,
    params,
    `agent_default_params.${agentType}`,
  );
  const args = [...configured];
  const end = args.indexOf("--");
  const promptArgs = end === -1 ? [] : args.splice(end);
  if (agentType === "claude") {
    args.push("--permission-mode", "default");
    args.push(
      ...claudeSessionIdArgs(input.assignedClaudeSessionId, configuredArgs),
    );
  }
  args.push(...params);
  appendModelEffortFlags(args, input);
  args.push(...promptArgs);
  return { binaryArgs: args, notifyCodexBypass: false };
}

export function terminalLaunchArgs(
  agentType: AgentClientId,
  config: Config | null | undefined,
  session: { model?: string; effort?: string } = {},
): string[] {
  return buildLaunchArgs({
    agentType,
    configuredArgs: getConfiguredAgentArgs(agentType, config),
    permFlags: getPermissionFlags(agentType, config),
    defaultFlags: getDefaultParamFlags(agentType, config),
    modelAlias: session.model,
    requestedEffort: session.effort,
    hasCodexPermissionMode: !!config?.agent_permission_modes?.codex,
  }).binaryArgs;
}

/** Per-session model/effort, appended AFTER config/default flags so the
 *  per-session choice wins (both CLIs take the last occurrence). Shared by
 *  TUI launch and print mode. */
export function appendModelEffortFlags(
  args: string[],
  input: {
    agentType: AgentClientId;
    modelAlias?: string;
    requestedEffort?: string;
  },
): void {
  const { agentType } = input;
  // A cloud choice runs on the provider's machines (cloudAgents/), never as a local flag.
  const modelAlias =
    input.modelAlias && cloudAgentModel(agentType, input.modelAlias) === null
      ? input.modelAlias
      : undefined;
  if (agentType === "claude") {
    if (modelAlias) args.push("--model", modelAlias);
    if (
      input.requestedEffort &&
      (CLAUDE_EFFORT_LEVELS as readonly string[]).includes(
        input.requestedEffort,
      )
    ) {
      args.push("--effort", input.requestedEffort);
    }
  } else if (agentType === "codex") {
    if (modelAlias) args.push("-m", modelAlias);
    if (
      input.requestedEffort &&
      (CODEX_EFFORT_LEVELS as readonly string[]).includes(input.requestedEffort)
    ) {
      args.push("-c", `model_reasoning_effort=${input.requestedEffort}`);
    }
  } else if (agentType === "opencode") {
    // opencode selects a model with `-m provider/model` (the picker's cliAlias);
    // it has no reasoning-effort launch flag.
    if (modelAlias) args.push("-m", modelAlias);
  } else if (agentType === "pi") {
    // pi selects a model with `--model provider/model`; its `--thinking` levels
    // ride the effort slot (launch-time only, like codex).
    if (modelAlias) args.push("--model", modelAlias);
    if (
      input.requestedEffort &&
      (PI_EFFORT_LEVELS as readonly string[]).includes(input.requestedEffort)
    ) {
      args.push("--thinking", input.requestedEffort);
    }
  } else if (agentType === "grok") {
    // grok selects a model with `-m <model-id>` (bare id, e.g. grok-4.6) and
    // takes reasoning effort as a launch flag (`--reasoning-effort`; the TUI's
    // effort menu is interactive-only, like codex's).
    if (modelAlias) args.push("-m", modelAlias);
    if (
      input.requestedEffort &&
      (GROK_EFFORT_LEVELS as readonly string[]).includes(input.requestedEffort)
    ) {
      args.push("--reasoning-effort", input.requestedEffort);
    }
  } else if (agentType === "cursor") {
    // cursor-agent selects a model with `--model <id>` (e.g. gpt-5, sonnet-4);
    // it has no reasoning-effort flag, effort rides the model id.
    if (modelAlias) args.push("--model", modelAlias);
  } else if (agentType === "muse") {
    // muse selects a model with `--model <model-id>` (bare id, e.g.
    // muse-spark-1.3-contributor) and takes reasoning effort as
    // `--reasoning-effort` (none|minimal|low|medium|high|xhigh|max|ultra).
    if (modelAlias) args.push("--model", modelAlias);
    if (
      input.requestedEffort &&
      (MUSE_EFFORT_LEVELS as readonly string[]).includes(input.requestedEffort)
    ) {
      args.push("--reasoning-effort", input.requestedEffort);
    }
  } else if (agentType === "antigravity") {
    // agy takes the base model id and the effort apart (`--model gemini-4-neon
    // --effort low` ran as gemini-4-neon-low, agy 1.5.14).
    if (modelAlias) args.push("--model", modelAlias);
    if (
      input.requestedEffort &&
      (ANTIGRAVITY_EFFORT_LEVELS as readonly string[]).includes(
        input.requestedEffort,
      )
    ) {
      args.push("--effort", input.requestedEffort);
    }
  }
}

export interface LaunchBinaryDeps {
  warn?: (message: string) => void;
  /** Test seam for the macOS fixed-path claude copy. */
  stable?: (opts: { warn?: (message: string) => void }) => string | null;
}

/**
 * The binary a session launches or resumes with — a registry lookup, except
 * claude on macOS, which runs from its fixed-path copy (stableClaudeBinary) so
 * the user's folder grants survive Claude Code updates.
 */
export function launchBinary(
  agentType: AgentClientId,
  deps: LaunchBinaryDeps = {},
): string {
  if (agentType === "claude") {
    const stable = (deps.stable ?? stableClaudeBinary)({ warn: deps.warn });
    if (stable) return stable;
  }
  return localAgentClient(agentType).binary;
}

export type PrintOutputFormat = "text" | "json" | "stream-json";

export interface PrintArgsInput {
  agentType: AgentClientId;
  prompt: string;
  configuredArgs: string;
  permFlags: string | null;
  defaultFlags: string | null;
  modelAlias?: string;
  requestedEffort?: string;
  outputFormat?: PrintOutputFormat;
  resumeId?: string;
  continueLast?: boolean;
  maxTurns?: number;
  systemPrompt?: string;
  appendSystemPrompt?: string;
  jsonSchema?: string;
  bare?: boolean;
  worktree?: boolean | string;
  extraArgs?: string[];
  /** The pre-assigned claude session id for a fresh run (claude only; ignored
   *  when resuming or continuing). */
  assignedClaudeSessionId?: string;
  /** Print-mode auto-approve for clients whose TUI launch has no perm flags
   *  (cursor --force, gemini --yolo). Default true; `--permission-mode default`
   *  turns it off. */
  autoApprove?: boolean;
}

/** `--session-id <id>` for a claude launch, unless the configured args already pin one. */
export function claudeSessionIdArgs(
  assigned: string | null | undefined,
  configuredArgs: string,
): string[] {
  return assigned && !configuredArgs.includes("--session-id")
    ? ["--session-id", assigned]
    : [];
}

export interface PrintArgsResult {
  binaryArgs: string[];
  /** Unified flags this client cannot honor; the CLI warns on these. */
  ignored: string[];
}

/**
 * Args for a client's native print / exec / run mode. Shares configured args,
 * permission flags, and model/effort mapping with TUI launch, then wraps them
 * in the client's print-mode token from the registry.
 */
export function buildPrintArgs(input: PrintArgsInput): PrintArgsResult {
  const { agentType, prompt } = input;
  const print = localAgentClient(agentType).printMode;
  const ignored: string[] = [];
  const args: string[] = [];
  const codexPromptArgs: string[] = [];

  if (print.kind === "subcommand") args.push(print.token);

  if (input.resumeId && input.continueLast) {
    // Resume names a session; continue is redundant.
  }
  if (agentType === "codex") {
    if (input.resumeId) args.push("resume", input.resumeId);
    else if (input.continueLast) args.push("resume", "--last");
  } else if (agentType === "opencode") {
    if (input.resumeId) args.push("-s", input.resumeId);
    else if (input.continueLast) args.push("--continue");
  } else if (agentType === "pi") {
    if (input.resumeId) args.push("--session", input.resumeId);
    else if (input.continueLast) args.push("--continue");
  } else if (agentType === "muse") {
    // `muse exec --session-id <uuid>` CONTINUES the session: verified live
    // (scratch HOME, echo provider) — the follow-up prompt appends a second
    // `started` run event to the SAME session.jsonl. No --last/--continue
    // analog on exec, so continueLast is dropped.
    if (input.resumeId) args.push("--session-id", input.resumeId);
  } else if (agentType === "gemini") {
    if (input.resumeId) args.push("-r", input.resumeId);
    else if (input.continueLast) args.push("-r", "latest");
  } else if (agentType === "antigravity") {
    // `agy --conversation <id>` / `--continue` (agy --help).
    if (input.resumeId) args.push("--conversation", input.resumeId);
    else if (input.continueLast) args.push("--continue");
  } else {
    if (input.resumeId) args.push("--resume", input.resumeId);
    else if (input.continueLast) args.push("--continue");
  }

  if (agentType === "claude" && !input.resumeId && !input.continueLast) {
    args.push(
      ...claudeSessionIdArgs(
        input.assignedClaudeSessionId,
        input.configuredArgs,
      ),
    );
  }

  const configured = splitFlags(input.configuredArgs);
  const end = configured.indexOf("--");
  if (agentType === "codex" && end !== -1)
    codexPromptArgs.push(...configured.splice(end));
  args.push(...configured);

  assertApprovalLaunchFlags(
    agentType,
    splitFlags(input.configuredArgs),
    `agent_args.${agentType}`,
  );
  const defaults = splitFlags(input.defaultFlags);
  assertApprovalLaunchFlags(
    agentType,
    defaults,
    `agent_default_params.${agentType}`,
  );
  if (agentType === "claude") args.push("--permission-mode", "default");
  args.push(...defaults);

  // Headless cursor-agent refuses an untrusted workspace unless told; the TUI
  // asks instead (answered by acceptTrustPrompt).
  if (agentType === "cursor" && !args.includes("--trust")) args.push("--trust");

  appendModelEffortFlags(args, input);
  if (agentType === "gemini" && input.modelAlias) {
    args.push("--model", input.modelAlias);
  }

  pushOutputFormat(args, agentType, input.outputFormat, ignored);

  if (input.maxTurns != null) {
    if (agentType === "claude" || agentType === "grok") {
      args.push("--max-turns", String(input.maxTurns));
    } else {
      ignored.push("--max-turns");
    }
  }

  if (input.systemPrompt) {
    if (agentType === "claude" || agentType === "pi")
      args.push("--system-prompt", input.systemPrompt);
    else if (agentType === "grok")
      args.push("--system-prompt-override", input.systemPrompt);
    else ignored.push("--system-prompt");
  }
  if (input.appendSystemPrompt) {
    if (agentType === "claude" || agentType === "pi")
      args.push("--append-system-prompt", input.appendSystemPrompt);
    else if (agentType === "grok")
      args.push("--rules", input.appendSystemPrompt);
    else ignored.push("--append-system-prompt");
  }
  if (input.jsonSchema) {
    if (
      agentType === "claude" ||
      agentType === "grok" ||
      agentType === "antigravity"
    )
      args.push("--json-schema", input.jsonSchema);
    else ignored.push("--json-schema");
  }
  if (input.bare) {
    if (agentType === "claude")
      assertApprovalLaunchFlags(agentType, ["--bare"], "cast exec arguments");
    else if (agentType === "opencode") args.push("--pure");
    else ignored.push("--bare");
  }
  if (input.worktree) {
    const name =
      typeof input.worktree === "string" ? input.worktree : undefined;
    if (
      agentType === "grok" ||
      agentType === "cursor" ||
      agentType === "gemini"
    ) {
      if (name) args.push("--worktree", name);
      else args.push("--worktree");
    } else {
      ignored.push("--worktree");
    }
  }

  args.push(...codexPromptArgs);
  if (print.kind === "flag") {
    if (print.promptAsValue) args.push(print.token, prompt);
    else {
      args.push(print.token);
      if (prompt) args.push(prompt);
    }
  } else if (prompt) {
    args.push(prompt);
  }

  if (input.extraArgs?.length) {
    assertApprovalLaunchFlags(agentType, input.extraArgs, "agent definition");
    args.push(...input.extraArgs);
  }

  return { binaryArgs: args, ignored };
}

function pushOutputFormat(
  args: string[],
  agentType: AgentClientId,
  format: PrintOutputFormat | undefined,
  ignored: string[],
): void {
  if (!format || format === "text") return;
  if (
    agentType === "claude" ||
    agentType === "cursor" ||
    agentType === "gemini" ||
    agentType === "antigravity"
  ) {
    // agy: --output-format text|json|stream-json (stream-json emits init,
    // step_update and result events, measured on 1.5.14).
    args.push("--output-format", format);
    return;
  }
  if (agentType === "grok") {
    args.push(
      "--output-format",
      format === "stream-json" ? "streaming-json" : "json",
    );
    return;
  }
  if (agentType === "codex") {
    args.push("--json");
    return;
  }
  if (agentType === "opencode") {
    args.push("--format", "json");
    return;
  }
  if (agentType === "pi") {
    args.push("--mode", "json");
    return;
  }
  if (agentType === "muse") {
    // muse's `--json` emits machine-readable JSONL events on stdout (a
    // stream by construction), so both json and stream-json map onto it.
    if (format === "json" || format === "stream-json") args.push("--json");
    else ignored.push("--output-format");
    return;
  }
  ignored.push("--output-format");
}

/** Shell-quote a binary + args: the `--dry-run` display, and a command line sh runs. */
export function formatPrintCommand(binary: string, args: string[]): string {
  return [binary, ...args].map(shellArg).join(" ");
}

import {
  AGENT_LAUNCH_UNSET_ENV,
  AGENT_SCRUBBED_ENV_VARS,
} from "../agentEnv.js";
import { agentSpawnPath } from "../agentSpawnPath.js";

type Env = Readonly<Record<string, string | undefined>>;
export type OwnedAccount =
  | { agent: "claude"; env: Env }
  | { agent: "codex"; home: string };

const accountKeys = new Set([
  "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
  "CLAUDE_CODE_SKIP_VERTEX_AUTH",
  "CLAUDE_CODE_SKIP_FOUNDRY_AUTH",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GCLOUD_PROJECT",
  "CLOUD_ML_REGION",
  "GOOGLE_VERTEX_LOCATION",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_BETAS",
  "ANTHROPIC_UNIX_SOCKET",
  "CLAUDE_CODE_API_KEY_HELPER_TTL_MS",
  "CLAUDE_CODE_CLIENT_CERT",
  "CLAUDE_CODE_CLIENT_KEY",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  "CODECAST_CC_ACCOUNT",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "CLAUDE_CODE_SUBAGENT_MODEL",
  "OTEL_EXPORTER_OTLP_HEADERS",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_API_BASE",
  "OPENAI_ORG_ID",
  "OPENAI_ORGANIZATION",
  "OPENAI_PROJECT",
  "OPENAI_PROJECT_ID",
  "CHATGPT_BASE_URL",
  "CODEX_OSS_BASE_URL",
  "CODEX_PROFILE",
  "CODEX_API_KEY",
  "CODEX_HOME",
  "CODECAST_CODEX_HOME",
]);

const sessionKeys = new Set<string>([
  ...AGENT_SCRUBBED_ENV_VARS,
  ...AGENT_LAUNCH_UNSET_ENV,
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ID",
  "CODECAST_SDK_SESSION",
  "CODECAST_RUN_ID",
  "CODECAST_CLAUDE_BACKEND",
  "CODECAST_LAUNCH_TOKEN",
  "CODECAST_SESSION_ID",
  "CODECAST_MANAGED_SESSION",
  "CAST_LAUNCHD_LABEL",
  "TMUX",
  "TMUX_PANE",
  "CODEX_THREAD_ID",
  "CODEX_SESSION_ID",
  "MCP_TOOL_TIMEOUT",
  "CLAUDE_CODE_EFFORT_LEVEL",
  "CLAUDE_CODE_MAX_OUTPUT_TOKENS",
]);

export function isProviderAccountKey(key: string): boolean {
  return (
    accountKeys.has(key) ||
    /^(?:AWS_|ANTHROPIC_(?:BEDROCK|VERTEX|FOUNDRY)_|CLAUDE_CODE_USE_|AZURE_OPENAI_)/u.test(
      key,
    )
  );
}

export function scrubProviderEnv(
  base: Env,
): Record<string, string | undefined> {
  const env = { ...base };
  for (const key of Object.keys(env)) {
    if (sessionKeys.has(key) || isProviderAccountKey(key)) delete env[key];
  }
  return env;
}

const extraKeys = new Set([
  "CODECAST_STABLE_MODE",
  "CODECAST_STABLE_GLOBAL",
  "CODECAST_STABLE_EXCLUDE",
  "CODECAST_CONVERSATION_ID",
  "CODECAST_RUN_ID",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_FORCE_SESSION_PERSISTENCE",
  "CLAUDE_CODE_EFFORT_LEVEL",
  "CLAUDE_CODE_MAX_OUTPUT_TOKENS",
]);

export function ownedProviderEnv(
  agent: "claude" | "codex",
  account: OwnedAccount | undefined,
  extraEnv: Env = {},
): Record<string, string | undefined> {
  const env = scrubProviderEnv(process.env);
  env.PATH = agentSpawnPath();
  if (account?.agent === "claude" && agent === "claude") {
    for (const [key, value] of Object.entries(account.env)) {
      if (value && key !== "CLAUDE_CONFIG_DIR") env[key] = value;
      else delete env[key];
    }
  } else if (account?.agent === "codex" && agent === "codex") {
    env.CODEX_HOME = account.home;
  } else if (account) {
    throw new Error(
      `The resolved account belongs to ${account.agent}, not ${agent}`,
    );
  }
  for (const [key, value] of Object.entries(extraEnv)) {
    if (!extraKeys.has(key) && !key.startsWith("FAKE_CLAUDE_"))
      throw new Error(`Owned launch overrides cannot set ${key}`);
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

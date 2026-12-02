export interface IsolatedDaemonPaths {
  homeDir: string;
  configDir: string;
  fakeClaudeDir: string;
  fakeCodexDir: string;
  tmuxTmpDir: string;
  binDir: string;
  convexUrl: string;
  siteUrl: string;
}

const HOST_ROUTING_KEYS = [
  "TMUX",
  "TMUX_PANE",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "XDG_RUNTIME_DIR",
  "CODEX_HOME",
  "CLAUDECODE",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "CONVEX_SELF_HOSTED_URL",
  "CONVEX_SELF_HOSTED_ADMIN_KEY",
  "CONVEX_DEPLOY_KEY",
  "CONVEX_DEPLOYMENT",
] as const;

const HOST_ROUTING_PREFIXES = ["CODECAST_", "CLAUDE_", "CC_"] as const;

export function buildIsolatedDaemonEnv(
  callerEnv: NodeJS.ProcessEnv,
  paths: IsolatedDaemonPaths,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(callerEnv)) {
    if ((HOST_ROUTING_KEYS as readonly string[]).includes(key)) continue;
    if (HOST_ROUTING_PREFIXES.some((prefix) => key.startsWith(prefix)))
      continue;
    env[key] = value;
  }
  return {
    ...env,
    HOME: paths.homeDir,
    CODECAST_DIR: paths.configDir,
    CODECAST_LOCAL_ONLY: "1",
    CLAUDE_CONFIG_DIR: paths.fakeClaudeDir,
    FAKE_CLAUDE_DIR: paths.fakeClaudeDir,
    FAKE_CODEX_DIR: paths.fakeCodexDir,
    TMUX_TMPDIR: paths.tmuxTmpDir,
    CC_ACCOUNTS_FORCE_FILE: "1",
    CONVEX_URL: paths.convexUrl,
    CONVEX_SITE_URL: paths.siteUrl,
    PATH: `${paths.binDir}:${callerEnv.PATH ?? ""}`,
  };
}

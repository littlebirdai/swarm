import * as fs from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { resolveCodexAccount } from "../codexAccounts.js";
import { decodeCodexAuth } from "../codexAuthDecode.js";
import { isProviderAccountKey, type OwnedAccount } from "./provider-env.js";
import {
  STABLE_ENV_CONVERSATION_ID,
  STABLE_ENV_EXCLUDE,
  STABLE_ENV_MODE,
  type StableLaunchPrefs,
} from "@codecast/snippets/stableContext";
import {
  accountLaunchInfo,
  activeProfileName,
  credentialHealth,
  launchAccountEnv,
  readActiveCredential,
  readProfileIndex,
  type LaunchAccountEnvSpec,
} from "../ccAccounts.js";
import { codecastHooksDir, STABLE_FEED_HOOK } from "../stableContextHooks.js";
import { writeHarnessFile } from "../harness.js";
import { shellQuote } from "../shellQuote.js";
import { STABLE_FEED_HOOK_FILE } from "../codecastOwned.js";
import { OwnedOpenError } from "./codex-pilot-settings.js";
import { claudeApprovalSettings } from "./approval-launch.js";
import type { EnsureBindingRequest } from "./types.js";

function parseEnvExports(filePath: string): Record<string, string> {
  const result: Record<string, string> = {};
  let content: string;
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    throw new OwnedOpenError(
      `Could not read Claude account credential file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      true,
    );
  }
  for (const rawLine of content.split("\n")) {
    const line = rawLine.trim();
    const match = /^export\s+([A-Z0-9_]+)=(.*)$/u.exec(line);
    if (!match) continue;
    const key = match[1]!;
    let value = match[2]!.trim();
    if (
      (value.startsWith("'") && value.endsWith("'")) ||
      (value.startsWith('"') && value.endsWith('"'))
    ) {
      value = value.slice(1, -1).replaceAll("'\\''", "'");
    }
    result[key] = value;
  }
  if (!Object.keys(result).length)
    throw new OwnedOpenError(
      `Claude account credential file ${filePath} contains no exports`,
      true,
    );
  for (const key of [
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  ]) {
    if (key in result && !result[key])
      throw new OwnedOpenError(
        `Claude account credential file ${filePath} has an empty ${key}`,
        true,
      );
  }
  return result;
}

export function resolveClaudeAccountEnv(
  pin: string | undefined,
  resolveSpec: (pin: string | undefined) => LaunchAccountEnvSpec = (p) =>
    launchAccountEnv(p),
): Record<string, string | undefined> {
  const spec = resolveSpec(pin);
  if (spec.unresolvedPin) {
    throw new OwnedOpenError(
      `Claude account "${spec.unresolvedPin}" could not be resolved on this machine`,
      true,
    );
  }
  const env: Record<string, string | undefined> = {};
  for (const file of spec.files) {
    Object.assign(env, parseEnvExports(file));
  }
  for (const [key, value] of Object.entries(spec.env)) {
    if (value) env[key] = value;
    else delete env[key];
  }
  return env;
}

export function stablePrefsFromTarget(
  request: Pick<EnsureBindingRequest, "target">,
): StableLaunchPrefs {
  const mode = request.target.isolation?.stableMode;
  const stable_mode: StableLaunchPrefs["stable_mode"] =
    mode === "off" || mode === "solo" || mode === "team" ? mode : undefined;
  const stable_exclude = request.target.isolation?.stableExclude;
  return {
    ...(stable_mode ? { stable_mode } : {}),
    ...(stable_exclude?.length ? { stable_exclude } : {}),
  };
}

export function resolveClaudeStableEnv(
  request: Pick<EnsureBindingRequest, "target">,
): Record<string, string | undefined> {
  const prefs = stablePrefsFromTarget(request);
  if (!prefs.stable_mode && !prefs.stable_exclude?.length) {
    return { [STABLE_ENV_MODE]: "off" };
  }
  const conversationId = request.target.conversationId;
  return {
    ...(prefs.stable_mode ? { [STABLE_ENV_MODE]: prefs.stable_mode } : {}),
    ...(prefs.stable_exclude?.length
      ? { [STABLE_ENV_EXCLUDE]: prefs.stable_exclude.join(",") }
      : {}),
    ...(conversationId && /^[a-z0-9]+$/iu.test(conversationId)
      ? { [STABLE_ENV_CONVERSATION_ID]: conversationId }
      : {}),
  };
}

export function ownedClaudeSettings(
  env: ReturnType<typeof resolveClaudeStableEnv>,
  approvalHookCommand?: string,
): string {
  const mode = env[STABLE_ENV_MODE];
  let settings: Parameters<typeof claudeApprovalSettings>[0] = {};
  if (mode === "team" || mode === "solo") {
    const file = join(codecastHooksDir(), STABLE_FEED_HOOK_FILE);
    writeHarnessFile(file, STABLE_FEED_HOOK, "stable-context", {
      mode: 0o755,
      executable: true,
    });
    settings = {
      hooks: {
        SessionStart: [
          {
            matcher: "",
            hooks: [
              { type: "command", command: shellQuote(file), timeout: 30 },
            ],
          },
        ],
      },
    };
  }
  if (approvalHookCommand)
    settings = claudeApprovalSettings(settings, approvalHookCommand);
  return JSON.stringify(settings);
}

function readSettings(
  file: string,
  parse: (source: string) => unknown,
): Record<string, unknown> | undefined {
  try {
    const result = parse(fs.readFileSync(file, "utf8"));
    if (typeof result !== "object" || result === null || Array.isArray(result))
      throw new Error("Expected a settings object");
    return result as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new OwnedOpenError(
      `${file} cannot be read: ${error instanceof SyntaxError ? "invalid settings syntax" : String(error)}`,
      true,
    );
  }
}

export function codexConfiguredMcpServers(account: OwnedAccount, cwd: string) {
  if (account.agent !== "codex") return [];
  const files = new Set([
    join(account.home, "config.toml"),
    "/etc/codex/config.toml",
  ]);
  let dir = resolve(cwd);
  for (;;) {
    files.add(join(dir, ".codex", "config.toml"));
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const servers = new Set<string>();
  for (const file of files) {
    const settings = readSettings(file, Bun.TOML.parse);
    for (const name of Object.keys(settings?.mcp_servers ?? {})) {
      servers.add(name);
    }
  }
  return [...servers].sort();
}

export function checkOwnedProviderSettings(
  account: OwnedAccount,
  project: string,
): void {
  const reject = (file: string, key: string): never => {
    throw new OwnedOpenError(
      `${file} sets ${key}, which selects another account or backend`,
      true,
    );
  };
  if (account.agent === "claude") {
    const files = [
      process.platform === "darwin"
        ? "/Library/Application Support/ClaudeCode/managed-settings.json"
        : "/etc/claude-code/managed-settings.json",
      ...[homedir(), project].flatMap((root) =>
        ["settings.json", "settings.local.json"].map((name) =>
          join(root, ".claude", name),
        ),
      ),
    ];
    for (const file of files) {
      const settings = readSettings(file, JSON.parse);
      if (!settings) continue;
      for (const key of [
        "apiKeyHelper",
        "awsCredentialExport",
        "awsAuthRefresh",
        "forceLoginMethod",
        "forceLoginOrgUUID",
      ]) {
        if (key in settings) reject(file, key);
      }
      for (const key of Object.keys(settings.env ?? {})) {
        if (isProviderAccountKey(key)) reject(file, `env.${key}`);
      }
    }
  } else {
    for (const file of [
      join(account.home, "config.toml"),
      join(project, ".codex", "config.toml"),
    ]) {
      const settings = readSettings(file, Bun.TOML.parse);
      if (!settings) continue;
      if ("model_provider" in settings && settings.model_provider !== "openai")
        reject(file, "model_provider");
      for (const [name, provider] of Object.entries(
        settings.model_providers ?? {},
      )) {
        for (const key of ["base_url", "env_key"]) {
          if (provider && typeof provider === "object" && key in provider)
            reject(file, `model_providers.${name}.${key}`);
        }
      }
    }
  }
}

export function resolveOwnedClaudeAccount(
  request: Pick<EnsureBindingRequest, "target">,
): OwnedAccount {
  const name = request.target.isolation?.ccAccount ?? activeProfileName();
  const signIn = () =>
    new OwnedOpenError(
      `Claude account ${name ?? "active login"} needs a new sign-in`,
      true,
    );
  if (name && readProfileIndex().profiles[name]?.login_expired_at)
    throw signIn();
  const spec = launchAccountEnv(name);
  const info = name && accountLaunchInfo(name);
  if (info && spec.files.includes(info.file) && info.expires_at <= Date.now())
    throw signIn();
  if (!spec.files.length && !spec.unresolvedPin) {
    const raw = readActiveCredential();
    if (!raw || !credentialHealth(raw).usable) throw signIn();
    const token = JSON.parse(raw).claudeAiOauth?.refreshToken;
    if (typeof token !== "string" || !token) throw signIn();
  }
  return { agent: "claude", env: resolveClaudeAccountEnv(name, () => spec) };
}

export function resolveOwnedCodexAccount(
  request: Pick<EnsureBindingRequest, "target">,
): OwnedAccount {
  const name = request.target.isolation?.codexAccount;
  const signIn = () =>
    new OwnedOpenError(
      `Codex account ${name ?? "active login"} needs a new sign-in`,
      true,
    );
  try {
    const { home } = resolveCodexAccount(name, {
      activeHome: join(process.env.HOME || homedir(), ".codex"),
    });
    const auth = decodeCodexAuth(
      fs.readFileSync(join(home, "auth.json"), "utf8"),
    );
    if (!auth.usable && !auth.api_key) throw signIn();
    return { agent: "codex", home };
  } catch {
    throw signIn();
  }
}

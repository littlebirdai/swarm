import * as fs from "node:fs";
import {
  STABLE_ENV_CONVERSATION_ID,
  STABLE_ENV_EXCLUDE,
  STABLE_ENV_MODE,
  type StableLaunchPrefs,
  type StableMode,
} from "@codecast/snippets/stableContext";
import { launchAccountPrefix } from "../ccAccounts.js";
import { ensureStableHookForLaunch } from "../stableContextHooks.js";
import type { EnsureBindingRequest } from "./types.js";

function parseEnvExports(filePath: string): Record<string, string> {
  const result: Record<string, string> = {};
  let content: string;
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch {
    return result;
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
  return result;
}

export function resolveClaudeAccountEnv(
  pin: string | undefined,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  try {
    const { prefix } = launchAccountPrefix(pin);
    if (!prefix) return env;
    for (const match of prefix.matchAll(/\bunset\s+([^;]+);/gu)) {
      for (const name of match[1]!.trim().split(/\s+/u)) {
        if (name) env[name] = undefined;
      }
    }
    for (const match of prefix.matchAll(
      /\b(?:\.|source)\s+'((?:[^']|'\\'')+)'/gu,
    )) {
      const file = match[1]!.replaceAll("'\\''", "'");
      Object.assign(env, parseEnvExports(file));
    }
  } catch {}
  return env;
}

export function stablePrefsFromTarget(
  request: Pick<EnsureBindingRequest, "target">,
): StableLaunchPrefs {
  const mode = request.target.isolation?.stableMode;
  const stable_mode: StableMode | undefined =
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
  ensureStableHookForLaunch("claude", undefined, prefs);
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

export function resolveOwnedClaudeEnv(
  request: Pick<EnsureBindingRequest, "target">,
): Record<string, string | undefined> {
  return {
    ...resolveClaudeAccountEnv(request.target.isolation?.ccAccount),
    ...resolveClaudeStableEnv(request),
  };
}

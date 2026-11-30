import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  STABLE_ENV_CONVERSATION_ID,
  STABLE_ENV_EXCLUDE,
  STABLE_ENV_MODE,
} from "@codecast/snippets/stableContext";
import {
  invalidateAccountsCache,
  STORE_OUTRANKING_ENV,
  writeAccountToken,
} from "../ccAccounts.js";
import {
  OwnedOpenError,
  isTerminalOwnedFailure,
} from "./codex-pilot-settings.js";
import {
  checkOwnedProviderSettings,
  ownedClaudeSettings,
  resolveClaudeAccountEnv,
  resolveOwnedClaudeAccount,
  resolveClaudeStableEnv,
  stablePrefsFromTarget,
} from "./owned-launch-env.js";

describe("owned launch env and error classification", () => {
  const savedConfigDir = process.env.CODECAST_CONFIG_DIR;
  const savedCodecastDir = process.env.CODECAST_DIR;
  let tempDir: string | undefined;

  afterEach(() => {
    if (savedConfigDir === undefined) delete process.env.CODECAST_CONFIG_DIR;
    else process.env.CODECAST_CONFIG_DIR = savedConfigDir;
    if (savedCodecastDir === undefined) delete process.env.CODECAST_DIR;
    else process.env.CODECAST_DIR = savedCodecastDir;
    invalidateAccountsCache();
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  const baseTarget = {
    conversationId: "conv123",
    epoch: 1,
    requestedAgent: "claude" as const,
    transport: "sdk" as const,
    projectPath: "/repo",
  };

  test("resolveClaudeAccountEnv reads real token fixture data and fails closed on missing pin", () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "owned-launch-env-"));
    process.env.CODECAST_CONFIG_DIR = tempDir;
    invalidateAccountsCache();
    const token = `sk-ant-oat01-${"x".repeat(60)}`;
    writeAccountToken("union", token);

    const env = resolveClaudeAccountEnv("union");
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(token);
    expect(env.CODECAST_CC_ACCOUNT).toBe("union");
    for (const key of STORE_OUTRANKING_ENV) {
      if (key !== "CLAUDE_CODE_OAUTH_TOKEN") {
        expect(key in env).toBe(false);
        expect(env[key]).toBeUndefined();
      }
    }

    expect(() => resolveClaudeAccountEnv("missing-profile")).toThrow(
      OwnedOpenError,
    );
  });

  test("empty Claude token exports and expired logins fail before launch", () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "owned-claude-account-"));
    process.env.CODECAST_DIR = tempDir;
    process.env.CODECAST_CONFIG_DIR = tempDir;
    const file = path.join(tempDir, "empty-token");
    fs.writeFileSync(file, "export CLAUDE_CODE_OAUTH_TOKEN=''\n");
    expect(() =>
      resolveClaudeAccountEnv("expired", () => ({
        files: [file],
        env: {},
        unset: [],
      })),
    ).toThrow("has an empty CLAUDE_CODE_OAUTH_TOKEN");
    fs.writeFileSync(
      path.join(tempDir, "cc-accounts.json"),
      JSON.stringify({
        profiles: { expired: { login_expired_at: 1 } },
      }),
    );
    invalidateAccountsCache();
    expect(() =>
      resolveOwnedClaudeAccount({
        target: { ...baseTarget, isolation: { ccAccount: "expired" } },
      }),
    ).toThrow("Claude account expired needs a new sign-in");
  });

  test("Claude project settings cannot select a different credential", () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "owned-claude-config-"));
    const projectSettings = path.join(tempDir, ".claude", "settings.json");
    fs.mkdirSync(path.dirname(projectSettings));
    fs.writeFileSync(
      projectSettings,
      JSON.stringify({ env: { ANTHROPIC_API_KEY: "fixture" } }),
    );
    expect(() =>
      checkOwnedProviderSettings({ agent: "claude", env: {} }, tempDir!),
    ).toThrow(`${projectSettings} sets env.ANTHROPIC_API_KEY`);
  });

  test("the per-launch Claude settings hook reads stable context with no user settings", () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "owned-claude-settings-"));
    process.env.CODECAST_CONFIG_DIR = tempDir;
    const rendered = path.join(tempDir, "stable-cache", "rendered-conv123.txt");
    fs.mkdirSync(path.dirname(rendered));
    fs.writeFileSync(rendered, "A local stable block");
    const env = {
      HOME: tempDir,
      CODECAST_DIR: tempDir,
      CODECAST_STABLE_MODE: "solo",
      CODECAST_CONVERSATION_ID: "conv123",
    };
    const bundle = JSON.parse(
      ownedClaudeSettings(env, "/fixture/check-approval"),
    );
    expect(bundle.hooks.PreToolUse).toMatchObject([
      {
        matcher: "*",
        hooks: [{ type: "command", command: "/fixture/check-approval" }],
      },
    ]);
    expect(bundle).not.toHaveProperty("permissions");
    const hook = bundle.hooks.SessionStart[0].hooks[0];
    const result = Bun.spawnSync(["/bin/bash", "-c", hook.command], { env });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("A local stable block");
    expect(fs.readFileSync(rendered, "utf8")).toBe("");
  });

  test("settings that select another provider fail by file and key", () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "owned-codex-settings-"));
    const file = path.join(tempDir, "config.toml");
    fs.writeFileSync(file, '[model_providers.alt]\nenv_key = "OTHER_KEY"');
    expect(() =>
      checkOwnedProviderSettings({ agent: "codex", home: tempDir! }, tempDir!),
    ).toThrow(`${file} sets model_providers.alt.env_key`);
  });

  test("run routing comes from per-launch values", async () => {
    const { ownedProviderEnv, scrubProviderEnv } =
      await import("./provider-env.js");
    expect(
      scrubProviderEnv({ CODECAST_RUN_ID: "old", HTTPS_PROXY: "proxy" }),
    ).toEqual({ HTTPS_PROXY: "proxy" });
    expect(
      ownedProviderEnv("claude", undefined, { CODECAST_RUN_ID: "2" })
        .CODECAST_RUN_ID,
    ).toBe("2");
    expect(() =>
      ownedProviderEnv("codex", undefined, { CODEX_HOME: "other" }),
    ).toThrow("CODEX_HOME");
  });

  test("stablePrefsFromTarget extracts valid stable mode and exclusions", () => {
    expect(
      stablePrefsFromTarget({
        target: {
          ...baseTarget,
          isolation: {
            stableMode: "team",
            stableExclude: ["personal", "secrets"],
          },
        },
      }),
    ).toEqual({
      stable_mode: "team",
      stable_exclude: ["personal", "secrets"],
    });
  });

  test("resolveClaudeStableEnv defaults to off when unset and passes mode, exclude, and conversation id when set", () => {
    expect(
      resolveClaudeStableEnv({
        target: baseTarget,
      }),
    ).toEqual({ [STABLE_ENV_MODE]: "off" });

    expect(
      resolveClaudeStableEnv({
        target: {
          ...baseTarget,
          isolation: {
            stableMode: "solo",
            stableExclude: ["foo", "bar"],
          },
        },
      }),
    ).toEqual({
      [STABLE_ENV_MODE]: "solo",
      [STABLE_ENV_EXCLUDE]: "foo,bar",
      [STABLE_ENV_CONVERSATION_ID]: "conv123",
    });
  });

  test("isTerminalOwnedFailure distinguishes terminal open refusals from transient errors", () => {
    expect(isTerminalOwnedFailure(new OwnedOpenError("refused", true))).toBe(
      true,
    );
    expect(isTerminalOwnedFailure(new OwnedOpenError("503", false))).toBe(
      false,
    );
    expect(isTerminalOwnedFailure(new Error("transient network error"))).toBe(
      false,
    );
  });
});

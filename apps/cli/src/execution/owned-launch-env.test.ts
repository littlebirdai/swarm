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
  resolveClaudeAccountEnv,
  resolveClaudeStableEnv,
  stablePrefsFromTarget,
} from "./owned-launch-env.js";

describe("owned launch env and error classification", () => {
  const savedConfigDir = process.env.CODECAST_CONFIG_DIR;
  let tempDir: string | undefined;

  afterEach(() => {
    if (savedConfigDir === undefined) delete process.env.CODECAST_CONFIG_DIR;
    else process.env.CODECAST_CONFIG_DIR = savedConfigDir;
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
        expect(key in env).toBe(true);
        expect(env[key]).toBeUndefined();
      }
    }

    expect(() => resolveClaudeAccountEnv("missing-profile")).toThrow(
      OwnedOpenError,
    );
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

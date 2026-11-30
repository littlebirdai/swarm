import { describe, expect, test } from "bun:test";
import {
  STABLE_ENV_CONVERSATION_ID,
  STABLE_ENV_EXCLUDE,
  STABLE_ENV_MODE,
} from "@codecast/snippets/stableContext";
import {
  OwnedOpenError,
  isTerminalOwnedFailure,
} from "./codex-pilot-settings.js";
import {
  resolveClaudeStableEnv,
  stablePrefsFromTarget,
} from "./owned-launch-env.js";

describe("owned launch env and error classification", () => {
  test("stablePrefsFromTarget extracts valid stable mode and exclusions", () => {
    expect(
      stablePrefsFromTarget({
        target: {
          agent: "claude",
          conversationId: "conv123",
          isolation: {
            mode: "workspace",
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
        target: { agent: "claude", conversationId: "conv123" },
      }),
    ).toEqual({ [STABLE_ENV_MODE]: "off" });

    expect(
      resolveClaudeStableEnv({
        target: {
          agent: "claude",
          conversationId: "conv123",
          isolation: {
            mode: "workspace",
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

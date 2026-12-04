import { describe, expect, test } from "bun:test";
import {
  chatSendOrigin,
  personEnv,
  sessionIdFromEnv,
  workOriginStamp,
} from "./sessionIdentity.js";

describe("chatSendOrigin", () => {
  test.each([
    ["CLAUDE_CODE_SESSION_ID", "claude-session"],
    ["CODEX_THREAD_ID", "native-codex-thread"],
    ["CODEX_SESSION_ID", "codex-session"],
    ["GROK_SESSION_ID", "grok-session"],
    ["SWARM_SESSION_ID", "codecast-session"],
    ["SWARM_MANAGED_SESSION", "managed-session"],
  ])("personifies chat sent with %s", (key, sessionId) => {
    expect(chatSendOrigin({ [key]: sessionId })).toEqual({
      origin: "agent",
      origin_session_id: sessionId,
    });
  });

  test("leaves a human shell unstamped", () => {
    expect(chatSendOrigin({})).toEqual({});
  });

  test("a Grok shell names its own session, not the conversation id beside it", () => {
    expect(
      sessionIdFromEnv({
        GROK_SESSION_ID: "01a1d23a-bcff-7360-8706-704c8fb3fed1",
        SWARM_CONVERSATION_ID: "jx75w1xw88hqbkwryzqtt4j2v98j4yyk",
      }),
    ).toBe("01a1d23a-bcff-7360-8706-704c8fb3fed1");
  });

  test("uses the native Codex thread before legacy wrapper identifiers", () => {
    expect(
      sessionIdFromEnv({
        CODEX_THREAD_ID: "current-thread",
        CODEX_SESSION_ID: "old-thread",
        SWARM_SESSION_ID: "wrapper-thread",
        SWARM_MANAGED_SESSION: "managed-thread",
      }),
    ).toBe("current-thread");
  });
});

describe("workOriginStamp", () => {
  test("a detected session is agent work bound to that conversation, even with --human", () => {
    expect(
      workOriginStamp({ sessionId: "sess-1", stdoutIsTTY: true, human: true }),
    ).toEqual({
      source: "agent",
      conversation_id: "sess-1",
    });
  });

  test("a person at a terminal is human", () => {
    expect(workOriginStamp({ sessionId: null, stdoutIsTTY: true })).toEqual({
      source: "human",
    });
  });

  test("--human is positive evidence without a TTY", () => {
    expect(
      workOriginStamp({ sessionId: null, stdoutIsTTY: false, human: true }),
    ).toEqual({ source: "human" });
  });

  test("a missed session with piped output stays off the shelf", () => {
    expect(workOriginStamp({ sessionId: null, stdoutIsTTY: false })).toEqual({
      source: "agent",
    });
    expect(workOriginStamp({ sessionId: null })).toEqual({ source: "agent" });
  });
});

describe("personEnv", () => {
  test("drops every variable that ties a command to an agent session, and keeps the rest", () => {
    const env = {
      CLAUDE_CODE_SESSION_ID: "s1",
      CODEX_THREAD_ID: "t",
      CODEX_SESSION_ID: "c",
      SWARM_SESSION_ID: "w",
      SWARM_MANAGED_SESSION: "m",
      SWARM_TASK_ID: "ct-1",
      SWARM_PLAN_ID: "pl-1",
      SWARM_CWD: "/x",
      PATH: "/bin",
      HOME: "/h",
    };
    const out = personEnv(env);
    expect(out).toEqual({ PATH: "/bin", HOME: "/h" });
    expect(sessionIdFromEnv(out)).toBeNull();
  });
});

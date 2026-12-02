import { describe, expect, test } from "bun:test";
import * as fs from "fs";
import {
  agentSwitchConversationId,
  codexForkParentIdFromHead,
  isAppServerOwnedCodexTranscript,
  isImportBornCodexRolloutFirstSight,
  isMissingAppServerThreadError,
  isTmuxSessionMetadataMatch,
  conversationUsesCodexAppServer,
  removeAppServerThreadRegistration,
  sessionFileStaleForAgent,
  upsertAppServerThreadRegistration,
} from "./daemon.js";

describe("Codex app-server transcript ownership", () => {
  const forkHead = (sessionId: string, parentId: string) =>
    JSON.stringify({
      type: "session_meta",
      payload: {
        id: sessionId,
        originator: "codex_cli_rs",
        source: "vscode",
        forked_from_id: parentId,
      },
    });

  test("recognizes an app-server fork before its returned thread id is registered", () => {
    const head = forkHead("thread-new", "import-source");
    expect(codexForkParentIdFromHead(head)).toBe("import-source");
    expect(
      isAppServerOwnedCodexTranscript(
        "thread-new",
        head,
        new Set(),
        new Set(),
        new Set(["import-source"]),
      ),
    ).toBe(true);
  });

  test("keeps registered and persisted app-server threads out of file sync", () => {
    const normalHead =
      '{"type":"session_meta","payload":{"originator":"codex_cli_rs","source":"vscode"}}';
    expect(
      isAppServerOwnedCodexTranscript(
        "thread-live",
        normalHead,
        new Set(["thread-live"]),
        new Set(),
        new Set(),
      ),
    ).toBe(true);
    expect(
      isAppServerOwnedCodexTranscript(
        "thread-persisted",
        normalHead,
        new Set(),
        new Set(["thread-persisted"]),
        new Set(),
      ),
    ).toBe(true);
    expect(
      isAppServerOwnedCodexTranscript(
        "thread-cli",
        normalHead,
        new Set(),
        new Set(),
        new Set(),
      ),
    ).toBe(false);
  });

  test("pins a rollout forked from a codecast import at EOF on first sight only", () => {
    // thread/fork timed out, the parent guard is gone, the file has never been read:
    // its replayed history must not become new messages.
    const importFile =
      "codecast-fork-2026-09-04T20-18-31-22b96cbf-2460-426a-8334-9cf6838815c1.jsonl";
    expect(isImportBornCodexRolloutFirstSight(0, importFile)).toBe(true);
    // Already positioned: appends after the pin are real turns.
    expect(isImportBornCodexRolloutFirstSight(6747184, importFile)).toBe(false);
    // A fork of an ordinary rollout (Codex Desktop re-open) syncs from the start.
    expect(
      isImportBornCodexRolloutFirstSight(
        0,
        "rollout-2026-09-04T16-18-58-01a06e13-0e36-7202-b795-4719aa020cf4.jsonl",
      ),
    ).toBe(false);
    expect(isImportBornCodexRolloutFirstSight(0, null)).toBe(false);
  });
});

describe("agent switch command gating", () => {
  test("holds delivery for an in-place agent switch", () => {
    expect(
      agentSwitchConversationId({
        command: "resume_session",
        args: JSON.stringify({ conversation_id: "conv-a", switch_agent: true }),
      }),
    ).toBe("conv-a");
  });

  test("ignores ordinary resumes and malformed command payloads", () => {
    expect(
      agentSwitchConversationId({
        command: "resume_session",
        args: JSON.stringify({ conversation_id: "conv-a" }),
      }),
    ).toBeUndefined();
    expect(
      agentSwitchConversationId({ command: "kill_session", args: "{" }),
    ).toBeUndefined();
  });
});

describe("app-server thread registration", () => {
  test("keeps conversation and thread mappings one-to-one", () => {
    const threads = new Map<
      string,
      { threadId: string; conversationId: string }
    >();
    const conversations = new Map<string, string>();

    upsertAppServerThreadRegistration(
      threads,
      conversations,
      "conv-a",
      "thread-1",
    );
    upsertAppServerThreadRegistration(
      threads,
      conversations,
      "conv-b",
      "thread-1",
    );

    expect(conversations.get("conv-a")).toBeUndefined();
    expect(conversations.get("conv-b")).toBe("thread-1");
    expect(threads.get("thread-1")).toEqual({
      threadId: "thread-1",
      conversationId: "conv-b",
    });
  });

  test("drops both sides of the mapping on removal", () => {
    const threads = new Map<
      string,
      { threadId: string; conversationId: string }
    >();
    const conversations = new Map<string, string>();

    upsertAppServerThreadRegistration(
      threads,
      conversations,
      "conv-a",
      "thread-1",
    );
    removeAppServerThreadRegistration(threads, conversations, "conv-a");

    expect(conversations.size).toBe(0);
    expect(threads.size).toBe(0);
  });

  test("requires an exact full session id match for tmux metadata", () => {
    const sessionA = "019d1bd3-d1dc-7d32-8fd0-39d33ee384b3";
    const sessionB = "019d1bd3-3932-7d40-825e-eacedf960d05";

    expect(isTmuxSessionMetadataMatch(sessionA, sessionA)).toBe(true);
    expect(isTmuxSessionMetadataMatch(sessionA.slice(0, 8), sessionA)).toBe(
      false,
    );
    expect(isTmuxSessionMetadataMatch(sessionB, sessionA)).toBe(false);
  });
});

describe("Codex history import routing", () => {
  test("imports copied history through app-server before generic resume", () => {
    const source = fs.readFileSync(
      new URL("./daemon-commands/resume-forks.ts", import.meta.url),
      "utf8",
    );
    const start = source.search(
      /if \(\s*resumeAgentType === "codex" &&\s*\(parsed\.fork === true \|\| forceReconstitute\) &&\s*conversationId\s*\)/,
    );
    const end = source.indexOf("await resumeFallback(", start);
    const branch = source.slice(start, end);

    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    expect(branch).toContain("activeCodexAppServer.threadFork");
    expect(branch).toContain(
      "remapConversationSession(sessionId, realThreadId, conversationId)",
    );
    expect(branch).toContain('transport: "app-server"');
    expect(branch).not.toContain("autoResumeSession");
    expect(branch).not.toContain("tmux");
  });

  test("routes an agent switch to Codex through app-server, not tmux resume", () => {
    const source = fs.readFileSync(
      new URL("./daemon-commands/resume-forks.ts", import.meta.url),
      "utf8",
    );
    const resume = fs.readFileSync(
      new URL("./daemon-commands/resume-session.ts", import.meta.url),
      "utf8",
    );
    expect(resume).toMatch(
      /parsed\.switch_agent === true &&\s*conversationId &&\s*resumeAgentType !== "codex"/,
    );

    const start = source.search(
      /if \(\s*resumeAgentType === "codex" &&\s*\(parsed\.fork === true \|\| forceReconstitute\) &&\s*conversationId\s*\)/,
    );
    const end = source.indexOf("await resumeFallback(", start);
    const branch = source.slice(start, end);

    expect(branch).toContain("activeCodexAppServer.threadFork");
    expect(branch).toContain("threadForkTimeoutMsForBytes(importBytes)");
    expect(branch).toMatch(/\},\s*forkTimeoutMs,?\s*\)/);
    expect(branch).toContain(
      "switchingAgent ? { switched: true } : { forked: true }",
    );
    expect(branch).toContain('transport: "app-server"');
    expect(branch).toContain("unregisterManagedSession(sessionId)");
    expect(branch).toContain(
      "setSessionError(conversationId, commandOutcome.error)",
    );
    expect(branch.indexOf("unregisterManagedSession(sessionId)")).toBeLessThan(
      branch.indexOf("setSessionError(conversationId, commandOutcome.error)"),
    );
    expect(branch).not.toContain("autoResumeSession");
    expect(branch.indexOf("pendingAppServerForkParents.add")).toBeLessThan(
      branch.indexOf("registerAppServerConversation"),
    );
    expect(branch.indexOf("registerAppServerConversation")).toBeLessThan(
      branch.indexOf("pendingAppServerForkParents.delete"),
    );
  });

  test("does not skip an in-place agent switch because a resume is already in flight", () => {
    const source = fs.readFileSync(
      new URL("./daemon-commands/resume-session.ts", import.meta.url),
      "utf8",
    );
    expect(source).toContain(
      "resumeInFlight.has(sessionId) && parsed.switch_agent !== true",
    );
  });

  test("a switch kill is identified from its own args, not only the in-batch resume", () => {
    const source = fs.readFileSync(
      new URL("./daemon-commands/session-lifecycle.ts", import.meta.url),
      "utf8",
    );
    const start = source.indexOf('case "kill_session":');
    const end = source.indexOf("cast hibernate", start);
    const body = source.slice(start, end);
    expect(body).toContain("parsed.switch_agent === true");
    expect(body).toContain("killConversationBackendsForAgentSwitch");
  });

  test("an in-place switch tears the old backend down instead of dropping its map", () => {
    const source = fs.readFileSync(
      new URL("./daemon-commands/resume-session.ts", import.meta.url),
      "utf8",
    );
    const start = source.search(
      /if \(\s*parsed\.switch_agent === true &&\s*conversationId &&\s*resumeAgentType !== "codex"\s*\)/,
    );
    const end = source.indexOf("// opencode API fork.", start);
    const branch = source.slice(start, end);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    expect(branch).toMatch(
      /teardownConversationBackendsLive\(\s*conversationId/,
    );
    expect(branch).not.toContain("removeAppServerThreadRegistration");
    expect(branch).not.toContain("forgetPersistedAppServerConversation");
  });
});

describe("one conversation, one agent", () => {
  test("only a provably missing thread counts as gone", () => {
    expect(isMissingAppServerThreadError(new Error("thread not found"))).toBe(
      true,
    );
    expect(
      isMissingAppServerThreadError(new Error("No rollout found for thread")),
    ).toBe(true);
    expect(
      isMissingAppServerThreadError(
        new Error("Request turn/start timed out after 30000ms"),
      ),
    ).toBe(false);
    expect(isMissingAppServerThreadError(new Error("socket hang up"))).toBe(
      false,
    );
    expect(isMissingAppServerThreadError("turn/start timed out")).toBe(false);
  });

  test("Codex app-server delivery is only for a conversation that is still Codex", () => {
    expect(conversationUsesCodexAppServer(undefined)).toBe(true);
    expect(conversationUsesCodexAppServer(null)).toBe(true);
    expect(conversationUsesCodexAppServer("")).toBe(true);
    expect(conversationUsesCodexAppServer("codex")).toBe(true);
    expect(conversationUsesCodexAppServer("grok")).toBe(false);
    expect(conversationUsesCodexAppServer("claude_code")).toBe(false);
    expect(conversationUsesCodexAppServer("claude")).toBe(false);
    expect(sessionFileStaleForAgent("codex", "grok")).toBe(true);
    expect(sessionFileStaleForAgent("codex", "codex")).toBe(false);
    expect(sessionFileStaleForAgent(undefined, "grok")).toBe(false);

    const source = fs.readFileSync(
      new URL("./daemon.ts", import.meta.url),
      "utf8",
    );
    const rehydrate = source.slice(
      source.indexOf("async function rehydratePersistedAppServerThreads"),
      source.indexOf("log(`[codex-app-server] resumed thread"),
    );
    expect(rehydrate).toContain("not Codex after switch");

    const resumeInner = source.slice(
      source.indexOf("async function autoResumeSessionInner("),
      source.indexOf("const storeOwnedResumeType = agentTypeHint"),
    );
    expect(resumeInner).toContain(
      "sessionFileStaleForAgent(sessionFile?.agentType, agentTypeHint)",
    );
  });
});

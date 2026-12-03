import type {
  ResumeFatalReason,
  SessionFileInfo,
} from "./daemon-commands/dependencies.js";
import type { StartedPaneState } from "./resume-state.js";
import {
  type AgentClientId,
  fromConvexAgentType,
  agentReconstitutes,
} from "@codecast/agent-clients/agentClients";

// How long to wait for a cold-resumed agent to render its prompt before giving up.
// A `claude --resume` replays the whole transcript on boot, so the window scales
// with JSONL size. The floor was 15s, which was too tight for a from-scratch
// (reconstituted) session — the boot would still be initializing when the poll
// gave up, and the optimistic inject pasted into a half-booted/dead shell. 30s
// floor gives a normal cold boot room to finish.
//
// The 500KB step exists because the old 1MB boundary put an 880KB transcript in
// the 30s tier while Claude needed 38-71s to render its prompt for it — so every
// restart of that session reported a timeout even when the boot was fine.
export function resumeReadinessPollMs(jsonlSizeBytes: number): number {
  if (jsonlSizeBytes > 10_000_000) return 120_000;
  if (jsonlSizeBytes > 1_000_000) return 90_000;
  if (jsonlSizeBytes > 500_000) return 60_000;
  return 30_000;
}

// 5 min cooldown after max failures

export const UUID_JSONL_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;

export function classifyClaudeResumeFatalReason(
  paneContent: string,
): ResumeFatalReason | null {
  if (/No conversation found with session ID:/i.test(paneContent))
    return "missing_conversation";
  if (/Session not found/i.test(paneContent)) return "session_not_found";
  return null;
}

export function shouldMaterializeFreshClaudeSession(
  reason: ResumeFatalReason | null | undefined,
): boolean {
  return reason === "missing_conversation" || reason === "session_not_found";
}

// A fatal reading has to hold before a launch is given up. A login shell still
// running its profile prints its own errors after the typed launch's echo and
// before the shell echoes it again (a Mac profile's brew line on a Linux host:
// "-bash: /opt/homebrew/bin/brew: No such file or directory"). Read alone, that
// pane looked like a launch that died: a second claude took the station's
// conversation, and the briefed hand ran unwatched until its station killed the
// empty one (ct-61743, Oct 29). A launch that failed stays failed.
export const STARTED_FATAL_CONFIRM_MS = 4000;

/** `state` for the pane `key`, a fatal reading counted only once it has held STARTED_FATAL_CONFIRM_MS: booting until then. */
export function heldFatal(
  since: Map<string, number>,
  key: string,
  state: StartedPaneState,
  now: number,
): StartedPaneState {
  if (state !== "fatal") {
    since.delete(key);
    return state;
  }
  const first = since.get(key) ?? now;
  if (now - first >= STARTED_FATAL_CONFIRM_MS) {
    since.delete(key);
    return "fatal";
  }
  since.set(key, first);
  return "booting";
}

// codecast owns a transcript GENERATOR for exactly two clients — claude and codex
// (generateClaudeCodeJsonl / generateCodexJsonl). Every other client keeps its
// session in a store we do NOT produce: cursor/opencode in SQLite, pi/gemini/grok
// in their own JSONL dialects (grok: ~/.grok/sessions/<enc-cwd>/<uuid>/). So
// repairing/materializing/reconstituting a Claude-or-Codex JSONL for them is
// invalid, and when the write targets the client's own file it is DESTRUCTIVE —
// the opencode repair path copied opencode.db → .bak then wrote a Claude JSONL
// over the shared ~/.local/share/opencode/opencode.db, clobbering every session
// in it (ct-39174 / ct-39178). These clients recover by a plain re-resume; never
// regenerate a transcript for them.
export function clientOwnsSessionStore(
  agentType: AgentClientId | undefined | null,
): boolean {
  return agentType != null && agentType !== "claude" && agentType !== "codex";
}

// Codex app-server delivery is only legal while the conversation's declared
// agent IS Codex. After an in-place switch the divider lands immediately, but
// the persisted thread can be rehydrated and steal the next message (jx7dj4aq:
// "Now using Grok", then Codex's usage-limit reply). Unknown (old backend, no
// stamp) fails open so existing Codex delivery keeps working.
export function conversationUsesCodexAppServer(
  agentType: string | null | undefined,
): boolean {
  if (agentType == null || agentType === "") return true;
  return fromConvexAgentType(agentType) === "codex";
}

// A leftover transcript from the previous agent after an in-place switch.
// Resume must ignore it and rebuild as the conversation's declared agent.
/** The transcript a rebuilt session resumes from. The rebuild keeps the
 *  session id, so the index can still name the old agent's transcript for it
 *  (a grok session switched to Claude, jx7c12d 2026-11-18), and resuming that
 *  file relaunches the agent the switch just left. What was written wins. */
export function rebuiltSessionFile(
  found: SessionFileInfo | null,
  writtenPath: string,
  agentType: AgentClientId,
  exists: (p: string) => boolean,
): SessionFileInfo | null {
  if (found && !sessionFileStaleForAgent(found.agentType, agentType))
    return found;
  return writtenPath && exists(writtenPath)
    ? { path: writtenPath, agentType }
    : null;
}

export function sessionFileStaleForAgent(
  fileAgent: AgentClientId | undefined | null,
  conversationAgent: AgentClientId | undefined | null,
): boolean {
  return !!fileAgent && !!conversationAgent && fileAgent !== conversationAgent;
}

// Does an app-server error prove the thread is GONE? Only "thread not found" and
// "no rollout found" do. A timeout says nothing: under load turn/start routinely
// exceeds its deadline while the turn itself runs, so treating that as a dead
// thread retires a live binding and sends the next delivery down the fallback
// chain (2026-09-04).
export function isMissingAppServerThreadError(err: unknown): boolean {
  return /thread not found|no rollout found/i.test(
    err instanceof Error ? err.message : String(err),
  );
}

// The resume paths' twin of clientOwnsSessionStore: may a resume with NO local
// transcript fabricate one from the convex export? Only for the clients whose
// missing-transcript recovery has always been a local reconstitution — claude,
// codex, and an unhinted resume (which defaults to claude downstream). gemini is
// grandfathered: its reconstitution has always produced a claude-labeled JSONL
// and changing that is not this guard's job. Everything else (cursor, opencode,
// pi, grok) owns its session store: a missing transcript falls to the refuse /
// fresh-spawn branch — an honest failure, never a fabricated Claude JSONL. Both
// enumeration sites (autoResumeSessionInner and the resume_session handler) call
// THIS predicate, so a new client is excluded by default instead of silently
// joining the claude fallback.
export function mayReconstituteResumeTranscript(
  agentType: AgentClientId | undefined | null,
): boolean {
  // `undefined` is the daemon's "claude / unspecified" spelling.
  return agentType == null || agentReconstitutes(agentType);
}

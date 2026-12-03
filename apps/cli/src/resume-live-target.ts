import {
  launchTokenEnv,
  agentEnvScrub,
  AGENT_ENV_SCRUB,
  ensureClaudeSettingsPersistence,
  AGENT_SCRUBBED_ENV_VARS,
} from "./agentEnv.js";
import { worktreeEnvPrefix } from "./worktreeEnv.js";
import { hostAgentSocketEnv } from "./cloud/agentBridge.js";
import { withHarnessCause } from "./harness.js";
import { log, logDelivery } from "./daemon-log.js";
import { hasTmux } from "./tmux.js";
import type {
  ClaudeSessionInfo,
  ResumeOptions,
} from "./daemon-commands/dependencies.js";
import type { AgentClientId } from "@codecast/agent-clients/agentClients";
import { resumeSessionCache } from "./resume-state.js";
import {
  startedSessionTmux,
  sessionProcessCache,
} from "./transcript-pass-state.js";
import { sessionSocketName, sessionServerSockets } from "./tmuxRoute.js";
import { resumeShortId } from "./resumeCommand.js";
import { matchesTmuxConversation } from "./tmuxSessionLookup.js";
import { authorizesTeardown } from "@codecast/sessions/liveness";
import { shortId } from "./sessionProcessMatcher.js";
import { deviceId, isRemoteDevice } from "./remote/device.js";
import { resumeHost } from "./resume-host.js";

export function slugify(text: string, maxLen = 30): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLen)
    .replace(/-+$/, "");
}

/**
 * Ordered, de-duplicated list of tmux sessions to probe for a live agent before
 * spawning a fresh resume session. Priority: the cached resume tmux, then the
 * original started session (cc-<agent>-<convId> from start_session), then the
 * resume-named session. Including the started session is what stops a force-resume
 * of an already-live started session from spawning a parallel cc-resume- tmux and
 * splitting message delivery across two panes.
 */
export function resumeReuseCandidates(
  cachedTmux: string | undefined,
  startedTmux: string | undefined,
  resumeTmux: string,
): string[] {
  const out: string[] = [];
  for (const t of [cachedTmux, startedTmux, resumeTmux]) {
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

// Build the `env` prefix for an auto-resume command. Always strips CLAUDECODE so the
// resumed agent doesn't refuse to launch "inside another Claude Code session". For Claude,
// also pushes the "Resume from summary?" thresholds out of reach: that prompt fires for
// old/large sessions (default >70min AND >100k tokens) and blocks the TUI awaiting a choice,
// but a daemon auto-resume has no human at the pane to answer it — so it would wedge forever
// and trip the web stuck-banner into a kill+restart loop. There is no CLI flag for it, only
// these env gates (read by Claude Code as process.env.CLAUDE_CODE_RESUME_THRESHOLD_*).
// launchToken names the launch this resume IS (ct-49532). A resume leaves the
// previous process alive often enough that it is the main way an orphan ends up
// posting for a pane it no longer owns; the new token is what the daemon fences
// those posts out with.
export function buildResumeEnvPrefix(
  agentType: string,
  cwd?: string,
  launchToken?: string,
  opts: { effortSet?: boolean } = {},
): string {
  const token = launchTokenEnv(launchToken);
  const scrub = opts.effortSet
    ? agentEnvScrub(undefined, { effortSet: true })
    : AGENT_ENV_SCRUB;
  const prefix =
    agentType === "claude"
      ? `${scrub}${token} CLAUDE_CODE_RESUME_THRESHOLD_MINUTES=999999999 CLAUDE_CODE_RESUME_TOKEN_THRESHOLD=999999999999`
      : `${scrub}${token}`;
  const workspaceEnv = [cwd ? worktreeEnvPrefix(cwd) : "", hostAgentSocketEnv()]
    .filter(Boolean)
    .join(" ");
  return workspaceEnv ? `${prefix} ${workspaceEnv}` : prefix;
}

// The settings-level transcript pin (agentEnv.ts): idempotent, respects an
// authored value, logs only when it actually writes.
export function assertClaudePersistencePin(): void {
  try {
    const cause = {
      why: "daemon start: keep Claude Code transcripts on (CLAUDE_CODE_FORCE_SESSION_PERSISTENCE)",
      automatic: true,
    };
    if (
      withHarnessCause(cause, () => ensureClaudeSettingsPersistence()) ===
      "wrote"
    ) {
      log(
        "[AGENT-ENV] pinned CLAUDE_CODE_FORCE_SESSION_PERSISTENCE=1 in ~/.claude/settings.json",
      );
    }
  } catch (err) {
    log(
      `[AGENT-ENV] settings persistence pin failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// The same markers persisted in the tmux server's global environment seed every
// new pane before our `env -u` prefix runs (see agentEnv.ts). Clearing them
// there is idempotent and protects panes people open by hand too.
export function scrubTmuxGlobalEnv(): void {
  if (!hasTmux()) return;
  for (const v of AGENT_SCRUBBED_ENV_VARS) {
    try {
      resumeHost().tmuxExecSync(["set-environment", "-gu", v], {
        timeout: 3000,
      });
    } catch {}
  }
}

export interface ResolvedLiveSession {
  /** A live tmux target ready for injection (bare "cc-x" for cache/started/resume-name,
   *  "cc-x:win.pane" for a process-discovered pane), or null if no live tmux was found. */
  tmuxTarget: string | null;
  /** Where the live target came from (logging), or null when no live tmux was found. */
  source: "cache" | "started" | "resume-name" | "process" | null;
  /** The live agent process when discovered by process scan — lets callers fall back to
   *  direct-terminal (AppleScript/CLI) injection for agents not running inside tmux. */
  proc: ClaudeSessionInfo | null;
  /** True when a cached resume tmux existed and passed has-session. */
  cachedStillValid: boolean;
}

/**
 * Single source of truth for "is this session already running, and where do I inject?".
 * Probes, in order: the cached resume tmux, the original started session
 * (cc-<agent>-<convId>), an optional resume-named session, then a live OS process
 * (→ its tmux pane, or the bare process for non-tmux terminal injection). Read-only
 * apart from self-healing cache eviction (drops a cached entry whose tmux is gone or
 * whose agent has died).
 */
export async function resolveLiveTmuxTarget(
  conversationId: string | undefined,
  sessionId: string,
  agentType: AgentClientId,
  resumeTmuxName?: string,
): Promise<ResolvedLiveSession> {
  const cachedTmux = resumeSessionCache.get(sessionId);
  let cachedStillValid = false;

  const dropCache = () => {
    resumeSessionCache.delete(sessionId);
    resumeHost().stopCodexPermissionPoller(sessionId);
    resumeHost().stopManagedSessionHeartbeat(sessionId);
  };

  // 1. Cached resume tmux — verified before use; self-heals on gone/dead.
  if (cachedTmux) {
    let hasSessionOk = false;
    try {
      await resumeHost().tmuxExec(["has-session", "-t", cachedTmux], {
        timeout: 3000,
        killSignal: "SIGKILL",
      });
      hasSessionOk = true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Only a definitive "no such session" drops the cache — transient tmux errors
      // (timeout, EAGAIN) must not nuke a live mapping; just fall through to other probes.
      if (/can't find session|no such session|session not found/i.test(msg)) {
        logDelivery(
          `Cached tmux ${cachedTmux} gone (${msg.slice(0, 80)}), clearing cache`,
        );
        dropCache();
      } else {
        logDelivery(
          `Cached tmux ${cachedTmux} has-session transient error (${msg.slice(0, 80)}), keeping cache and falling through`,
        );
      }
    }
    if (hasSessionOk) {
      cachedStillValid = true;
      let agentAlive: boolean | null = null;
      try {
        agentAlive = await resumeHost().tmuxAgentLiveness(
          cachedTmux,
          sessionId,
        );
      } catch {}
      // Unknown is not dead: a probe that timed out under load once dropped a
      // live session here, and delivery fell through to AppleScript (jx751p3).
      if (agentAlive !== false) {
        if (agentAlive === null)
          logDelivery(
            `Cached tmux ${cachedTmux} liveness unknown (probe got no answer), keeping it`,
          );
        return {
          tmuxTarget: cachedTmux,
          source: "cache",
          proc: null,
          cachedStillValid: true,
        };
      }
      // Dead agent: drop the cache (leave the tmux in place) and keep probing.
      logDelivery(
        `Cached tmux ${cachedTmux} has no live agent, clearing cache (leaving tmux in place)`,
      );
      dropCache();
      cachedStillValid = false;
    }
  }

  // 2/3. Started session, then optional resume-named session — both verified alive.
  const derivedTmux = conversationId
    ? `cc-${agentType}-${conversationId.slice(-12)}`
    : undefined;
  const startedTmux = conversationId
    ? (startedSessionTmux.get(conversationId)?.tmuxSession ?? derivedTmux)
    : undefined;
  const socketPrefix = sessionSocketName("");
  const resumedTmux = sessionServerSockets()
    .map((socket) => socket.slice(socketPrefix.length))
    .filter(
      (name) =>
        name.includes("-resume-") &&
        name.endsWith(`-${resumeShortId(sessionId)}`),
    );
  const candidates = [
    ...new Set([
      ...resumeReuseCandidates(undefined, startedTmux, resumeTmuxName ?? ""),
      ...resumedTmux,
    ]),
  ];
  // This session's own tmux whose agent could not be seen: the route when the process lookup finds no pane.
  let unsureTmux: string | null = null;
  for (const candidate of candidates) {
    try {
      await resumeHost().tmuxExec(["has-session", "-t", candidate], {
        timeout: 3000,
        killSignal: "SIGKILL",
      });
      if (
        candidate === derivedTmux &&
        !(await matchesTmuxConversation(
          candidate,
          conversationId!,
          resumeHost().tmuxExec,
        ))
      )
        continue;
      if (
        resumedTmux.includes(candidate) &&
        !(await matchesTmuxConversation(
          candidate,
          sessionId,
          resumeHost().tmuxExec,
          "session",
        ))
      )
        continue;
      const alive = await resumeHost().tmuxAgentLiveness(candidate, sessionId);
      if (alive === null) unsureTmux ??= candidate;
      if (alive) {
        return {
          tmuxTarget: candidate,
          source: candidate === startedTmux ? "started" : "resume-name",
          proc: null,
          cachedStillValid,
        };
      }
    } catch {}
  }

  // 4. Live OS process → its tmux pane (or the bare process for AppleScript/CLI fallback).
  // Materialized sessions have no running process and CWD+timing heuristics false-positive.
  const isMaterialized = materializedSessions.has(sessionId);
  const proc = isMaterialized
    ? null
    : await resumeHost().findSessionProcess(sessionId, agentType);
  if (proc) {
    const verdict = await resumeHost().agentProcessVerdict(proc.pid);
    if (verdict === false) {
      // Leftover shell, not an agent — drop the stale process cache and give up on it.
      sessionProcessCache.delete(sessionId);
      return { tmuxTarget: null, source: null, proc: null, cachedStillValid };
    }
    // An unanswered ps leaves the pid this session resolved to as its agent.
    // Reading it as dead sent a live session (jx77xjt, 2026-10-16, load 500)
    // down the auto-resume path, which starts a second agent beside it.
    if (verdict === null)
      logDelivery(
        `ps gave no answer for pid=${proc.pid}; keeping it as session ${sessionId.slice(0, 8)}'s agent`,
      );
    let pane = await resumeHost().findTmuxPaneForTty(proc.tty, [
      ...(cachedTmux ? [cachedTmux] : []),
      ...candidates,
    ]);
    // A process can OUTLIVE the pane that launched it while still holding that
    // pane's tty. Kill the launch wrapper and the agent is reparented to init,
    // but its controlling terminal is unchanged, so the tty→pane map still points
    // here and this lookup "finds" a pane that can no longer reach it. Injecting
    // then types into whatever the shell left behind and the agent never sees it.
    //
    // This is what made ct-48187 unrecoverable rather than merely broken. The
    // pane tree check above had ALREADY reported the session dead and cleared the
    // cache; this branch then resurrected the same dead pane from a `ps` match,
    // claimed "already alive, reusing", and every retry re-entered the same loop.
    // Two liveness oracles disagreed and the weaker one won, so the recreate path
    // was never reached at all.
    //
    // A pane is only a route to a process if it is an ancestor of that process.
    if (
      pane &&
      authorizesTeardown(await resumeHost().paneRouteVerdict(pane, proc.pid))
    ) {
      log(
        `[ORPHAN] ${shortId(sessionId)} pid=${proc.pid} holds ${proc.tty} but is not in ${pane}'s process tree — pane cannot reach it`,
      );
      await resumeHost().reapOrphanedAgent(sessionId, proc.pid, pane);
      sessionProcessCache.delete(sessionId);
      return { tmuxTarget: null, source: null, proc: null, cachedStillValid };
    }
    // Claude often runs in a tmux pane whose pty mapping isn't visible (nested tmux, fresh
    // pane): fall back to a still-valid cached target rather than the AppleScript path,
    // which would type into the foreground terminal and silently drop the message.
    if (!pane && cachedStillValid && cachedTmux) pane = cachedTmux;
    if (!pane && unsureTmux) pane = unsureTmux;
    return {
      tmuxTarget: pane,
      source: pane ? "process" : null,
      proc,
      cachedStillValid,
    };
  }

  return { tmuxTarget: null, source: null, proc: null, cachedStillValid };
}

/** A live agent that no tmux pane holds (a herdr tab, a terminal): a resume now would start a second copy on its transcript. */
export const liveOutsideTmux = (live: ResolvedLiveSession): boolean =>
  !live.tmuxTarget && !!live.proc;

/** May this session come back now: the lifecycle gate and the single-owner gate, for autoResumeSession and its SDK branch. */
export async function resumeAllowed(
  sessionId: string,
  conversationId: string | undefined,
  opts: ResumeOptions | undefined,
): Promise<boolean> {
  const syncServiceRef = resumeHost().syncServiceRef();
  // Lifecycle gate: a killed/completed conversation must never come back on its
  // own. This is the chokepoint every AUTOMATIC resurrection path funnels through
  // (the health check's reconstitution, message-delivery resume, the warm pool,
  // repairAndResumeSession), so the check lives here rather than at each caller.
  // Fails OPEN on a lookup error.
  if (
    !opts?.userInitiated &&
    conversationId &&
    (await resumeHost().conversationForbidsResurrection(
      conversationId,
      sessionId,
      "RESUME",
      { trustStatusFallback: false },
    ))
  ) {
    return false;
  }

  // Single-owner resume gate — see resumeOwnerVerdict for the two rules it folds
  // together. One owner lookup serves both.
  const ownerInfo =
    conversationId && syncServiceRef
      ? await syncServiceRef.getConversationOwnerInfo(conversationId)
      : null;
  const verdict = resumeHost().resumeOwnerVerdict({
    conversationId,
    localDeviceId: deviceId(),
    isRemote: isRemoteDevice(),
    owner: ownerInfo,
  });
  if (verdict === "owned_by_other_device") {
    log(
      `[OWNER] skipping resume of ${sessionId.slice(0, 8)} — owned by device ${ownerInfo!.ownerDeviceId.slice(0, 8)}${ownerInfo!.ownerIsRemote ? " (remote)" : ""} (not ${deviceId().slice(0, 8)})`,
    );
    return false;
  }
  if (verdict === "remote_no_conversation") {
    log(
      `[OWNER] remote daemon skipping resume of ${sessionId.slice(0, 8)} — no conversation id to verify ownership`,
    );
    return false;
  }
  if (verdict === "remote_unowned") {
    const owner = ownerInfo?.ownerDeviceId;
    log(
      `[OWNER] remote daemon skipping resume of ${sessionId.slice(0, 8)} — owner=${owner ? owner.slice(0, 8) : "unowned"} (this device ${deviceId().slice(0, 8)})`,
    );
    return false;
  }
  return true;
}

const materializedSessions = new Set<string>();

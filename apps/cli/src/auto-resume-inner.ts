import * as os from "os";
import * as path from "path";
import * as fs from "fs";
import type { TitleCache } from "./titleCache.js";
import {
  type AgentClientId,
  localAgentClient,
} from "@codecast/agent-clients/agentClients";
import type { ResumeOptions } from "./daemon-commands/dependencies.js";
import { hasTmux } from "./tmux.js";
import { logDelivery, logConvexFailure, log } from "./daemon-log.js";
import {
  resumeFatalReasons,
  resumeSessionCache,
  managedHeartbeatSessions,
  accountLifecycleGate,
  CLAUDE_SPAWN_CREDENTIAL_GRACE_MS,
} from "./resume-state.js";
import {
  type ResolvedLiveSession,
  liveOutsideTmux,
  resolveLiveTmuxTarget,
  slugify,
} from "./resume-live-target.js";
import {
  resumeShortId,
  resumeTmuxName,
  resolveResumeAgentType,
  isValidResumeSessionId,
  buildNonClaudeResumeCommand,
} from "./resumeCommand.js";
import { isDeliveryVerdict } from "./pane-input-guard.js";
import { execFileAsync as _execFileAsync } from "./proc.js";
import {
  PS_ROWS_ARGS,
  parsePsRows,
  type PsRow,
  foreignSessionWriter,
} from "./foreignSessionWriter.js";
import {
  awaitRecentSessionFile,
  workflowAgentTranscriptPathFor,
} from "./session-file-index.js";
import {
  sessionFileStaleForAgent,
  mayReconstituteResumeTranscript,
} from "./resume-transcript-rules.js";
import { sessionExistsInOpencodeDb } from "./opencodeStorage.js";
import { deviceId } from "./remote/device.js";
import {
  reconstituteResumeTranscript,
  buildClaudeResumeCommand,
  relocateForeignOccupant,
  resumeLaunchLine,
  awaitResumedAgentReady,
} from "./resume-launch.js";
import { resolveSiteUrl, getAgentArgs } from "./config/types.js";
import { readFileHeadLines } from "./transcript-file-head.js";
import { extractSummaryTitle, extractMuseCwd, extractCwd } from "./parser.js";
import { extractCodexCwd } from "./codexSessionMeta.js";
import { grokSessionCwdFromTranscriptPath } from "./delta-transcript-pass.js";
import { ensureGrokFolderTrusted } from "./grokFolderTrust.js";
import { getPermissionFlags } from "./launchCommand.js";
import { TMUX_SIZE_ARGS } from "./terminal/daemon-bridge.js";
import { markClaudeSessionLive } from "./ccLiveGate.js";
import { resumeHost } from "./resume-host.js";

export async function autoResumeSessionInner(
  sessionId: string,
  titleCache: TitleCache,
  cwdOverride?: string,
  conversationId?: string,
  agentTypeHint?: AgentClientId,
  opts?: ResumeOptions,
): Promise<boolean> {
  const syncServiceRef = resumeHost().syncServiceRef();
  // Drop the outer hold: JSONL relocate, the live-pane fast path, and the
  // prompt poll do not read the keychain. The spawn below takes its own hold.
  opts?.onProcessSpawned?.();
  if (!hasTmux()) {
    logDelivery(
      `Cannot auto-resume ${sessionId.slice(0, 8)}: tmux not installed`,
    );
    return false;
  }
  const priorFatalReason = resumeFatalReasons.get(sessionId);
  if (priorFatalReason) {
    logDelivery(
      `Skipping auto-resume for ${sessionId.slice(0, 8)}: prior fatal reason=${priorFatalReason}`,
    );
    return false;
  }

  // Reuse an already-live, identity-verified agent pane: cache it and make
  // sure heartbeat/registration exist. Shared by the
  // cheap probe below and the full pre-recreate probe further down.
  const reuseLiveSession = async (
    live: ResolvedLiveSession,
    liveAgentType: AgentClientId,
  ): Promise<boolean> => {
    if (!live.tmuxTarget) return false;
    const bareName = live.tmuxTarget.split(":")[0];
    logDelivery(
      `Session ${resumeShortId(sessionId)} already alive in tmux=${live.tmuxTarget} (${live.source}), reusing`,
    );
    resumeSessionCache.set(sessionId, bareName);
    // Ensure heartbeat + sync registration exist (may be missing after daemon restart)
    if (
      syncServiceRef &&
      conversationId &&
      !managedHeartbeatSessions.has(sessionId)
    ) {
      syncServiceRef
        .registerManagedSession(
          sessionId,
          process.pid,
          bareName,
          conversationId,
        )
        .catch(logConvexFailure);
      syncServiceRef
        .updateSessionAgentStatus(conversationId, "connected")
        .catch(logConvexFailure);
      resumeHost().ensureManagedSessionHeartbeat(sessionId);
    }
    return true;
  };
  const refuseSecondCopy = (live: ResolvedLiveSession): boolean => {
    if (!liveOutsideTmux(live)) return false;
    logDelivery(
      `Not resuming ${resumeShortId(sessionId)}: pid=${live.proc!.pid} already runs it outside tmux`,
    );
    return true;
  };

  // FAST PATH: probe for a live pane BEFORE any Convex lookups, JSONL scans or
  // reconstitution. A resume aimed at an already-alive session (the web's
  // stuck-message auto-resume routinely fires while a delivery is in flight)
  // must cost tmux-probe milliseconds, not the full resume preamble — under
  // daemon load that preamble ran ~60s and pushed delivery past the UI's alarm
  // budget, turning a delivered message into a false "hasn't reached the agent".
  // The probe is identity-verified (isTmuxAgentAlive checks the pane's agent
  // declares THIS session), so reuse is safe without the ownership preamble —
  // resume commands are runner-addressed, and a verified-local live agent is
  // this daemon's to feed either way. Only runs with an agent-type hint; the
  // hintless case falls through to the full probe after type detection.
  if (agentTypeHint) {
    try {
      const fastLive = await resolveLiveTmuxTarget(
        conversationId,
        sessionId,
        agentTypeHint,
        resumeTmuxName(agentTypeHint, sessionId),
      );
      if (await reuseLiveSession(fastLive, agentTypeHint)) return true;
      if (refuseSecondCopy(fastLive)) return false;
    } catch (err) {
      if (isDeliveryVerdict(err)) throw err;
      logDelivery(
        `Live-session fast probe failed for ${sessionId.slice(0, 8)}, continuing with full resume: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // Another program's agent still running this session (another app's runner,
  // a person's terminal): a copy here would be a second writer on its
  // transcript (GitHub #88). Checked before any transcript repair below, which
  // would rewrite the file under that writer. A resume the person asked for
  // goes ahead.
  if (!opts?.userInitiated) {
    const rows = await _execFileAsync("ps", PS_ROWS_ARGS, {
      timeout: 5_000,
    }).then(
      ({ stdout }) => parsePsRows(String(stdout)),
      () => [] as PsRow[],
    );
    const writer = foreignSessionWriter(rows, sessionId, process.pid);
    if (writer) {
      logDelivery(
        `Not resuming ${resumeShortId(sessionId)}: pid=${writer.pid} outside Codecast already runs it (${writer.args.slice(0, 160)})`,
      );
      return false;
    }
  }

  // A native fork has no transcript of its own yet: the parent's stands in for
  // cwd resolution and readiness timing, and its absence means the fork cannot
  // run here (the client copies state it must be able to read).
  const forkFromSessionId = opts?.forkFromSessionId;
  // Awaited, because "missing" here is destructive: it rebuilds the transcript
  // from the server over whatever is on disk. The index walks every five
  // minutes and answers null for a younger transcript on the first ask, so the
  // plain lookup made a restart of a young session overwrite its real
  // transcript and then refuse to resume it.
  let sessionFile = await awaitRecentSessionFile(
    forkFromSessionId ?? sessionId,
  );
  if (sessionFileStaleForAgent(sessionFile?.agentType, agentTypeHint)) {
    logDelivery(
      `Ignoring ${sessionFile!.agentType} transcript for ${sessionId.slice(0, 8)} — conversation is now ${agentTypeHint}`,
    );
    sessionFile = null;
  }
  const config = resumeHost().readConfig();
  // cursor-agent and opencode each own their session store (SQLite: ~/.cursor,
  // ~/.local/share/opencode/opencode.db), and pi/grok own their JSONL trees under
  // ~/.pi and ~/.grok; resume needs no local Claude JSONL for any of them. Trust
  // the store-owned agent type HERE — via the hint, else what findSessionFile
  // detected — before the reconstitution below (mayReconstituteResumeTranscript)
  // can mislabel the session as claude and materialize a bogus Claude JSONL for
  // it, and before the transcript-cwd read (which would parse binary DB bytes).
  // A missing pi/grok file falls through to the refuse branch — an honest
  // failure, not a fabricated claude session.
  const storeOwnedResumeType = agentTypeHint ?? sessionFile?.agentType;
  const isStoreOwnedResume =
    storeOwnedResumeType === "cursor" || storeOwnedResumeType === "opencode";
  const isCursorResume = agentTypeHint === "cursor";
  // A store-owned client (opencode) never has a session file; its rebuild is
  // needed only when the store lacks the session (cross-device, or a synthetic
  // fork key) — an existing session resumes as-is.
  const storeLacksSession =
    storeOwnedResumeType === "opencode" &&
    !sessionExistsInOpencodeDb(sessionId);
  // The real transcript from the machine that ran it beats a regenerated one,
  // which has no tool results and no session folder (sessionTransfer.ts).
  if (
    !sessionFile &&
    !forkFromSessionId &&
    conversationId &&
    (agentTypeHint ?? "claude") === "claude" &&
    syncServiceRef
  ) {
    const { fetchSessionForResume } = await import("./sessionTransfer.js");
    const home = process.env.HOME || os.homedir();
    const svc = syncServiceRef;
    const fetchIt = () =>
      fetchSessionForResume({
        svc,
        conversationId,
        sessionId,
        deviceId: deviceId(),
        home,
        projectsDir: path.join(home, ".claude", "projects"),
        localCwd: (recorded) =>
          resumeHost().resolveResumeCwdOrRefuse({
            recordedCwd: recorded,
            cwdOverride,
            conversationId,
          }),
        bind: () =>
          resumeHost().mapSessionToConversation(sessionId, conversationId),
        log: logDelivery,
      });
    const fetched = opts?.duringTransfer
      ? await opts.duringTransfer(fetchIt)
      : await fetchIt();
    if (
      fetched === "cancelled" ||
      fetched === "superseded" ||
      fetched === "closed"
    ) {
      const why = {
        cancelled: "its transcript transfer was cancelled",
        superseded: "another resume took over while its transcript moved",
        closed: "it may no longer resume",
      }[fetched];
      logDelivery(`Not resuming ${sessionId.slice(0, 8)}: ${why}`);
      return false;
    }
    if (fetched) sessionFile = { path: fetched.jsonl, agentType: "claude" };
  }
  if (
    mayReconstituteResumeTranscript(storeOwnedResumeType) &&
    !sessionFile &&
    (!isStoreOwnedResume || storeLacksSession) &&
    conversationId &&
    config?.auth_token &&
    config?.convex_url
  ) {
    logDelivery(
      `Session ${sessionId.slice(0, 8)} not found locally, reconstituting from codecast...`,
    );
    try {
      const rebuilt = await reconstituteResumeTranscript({
        sessionId,
        conversationId,
        siteUrl: resolveSiteUrl(config),
        authToken: config.auth_token,
        cwdOverride,
        agentTypeHint,
        isStoreOwnedResume,
      });
      if (!rebuilt) return false;
      sessionId = rebuilt.sessionId;
      sessionFile = rebuilt.sessionFile;
    } catch (err) {
      logDelivery(
        `Reconstitution failed for ${sessionId.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  } else if (!sessionFile && !isStoreOwnedResume) {
    logDelivery(
      forkFromSessionId
        ? `Cannot fork ${forkFromSessionId.slice(0, 8)} → ${sessionId.slice(0, 8)}: parent transcript not on this machine`
        : `Cannot auto-resume ${sessionId.slice(0, 8)}: session JSONL file not found${!conversationId ? " (no conversation ID for reconstitution)" : ""}`,
    );
    return false;
  }

  // Every caller lands here (delivery, kill & restart, `cast restart <id>`):
  // a Workflow-tool agent transcript is never resumed as a session of its own.
  const workflowAgentTranscript =
    await workflowAgentTranscriptPathFor(sessionId);
  if (workflowAgentTranscript) {
    logDelivery(
      `Cannot auto-resume ${sessionId.slice(0, 8)}: workflow agent transcript (${workflowAgentTranscript}) — the host session owns it`,
    );
    return false;
  }

  const agentType: AgentClientId = resolveResumeAgentType(
    agentTypeHint,
    sessionFile?.agentType,
  );
  // Backstop against a poisoned session id (RCE): the resume line below is built by
  // interpolating this id and then TYPED INTO A LIVE SHELL via `tmux send-keys -l`.
  // The watchers now refuse to ingest a malformed id, but a row poisoned before that
  // fix can still arrive from convex as the authoritative session_id — refuse it here
  // (both the claude and non-claude branches converge on this id) rather than build a
  // command around shell metacharacters. Honest failure, no execution; the fatal
  // reason stops the resume-retry loop from re-attempting it forever.
  if (!isValidResumeSessionId(agentType, sessionId)) {
    log(
      `[SECURITY] Refusing resume of ${agentType} session with malformed id: ${JSON.stringify(sessionId.slice(0, 80))}`,
    );
    resumeFatalReasons.set(sessionId, "invalid_session_id");
    return false;
  }
  if (
    forkFromSessionId &&
    (!localAgentClient(agentType).forkCmd ||
      !isValidResumeSessionId(agentType, forkFromSessionId))
  ) {
    log(
      `[SECURITY] Refusing native fork for ${agentType}: ${localAgentClient(agentType).forkCmd ? `malformed parent id ${JSON.stringify(forkFromSessionId.slice(0, 80))}` : "no forkCmd"}`,
    );
    return false;
  }
  const jsonlPath = isStoreOwnedResume ? "" : sessionFile!.path;
  const jsonlContent = isStoreOwnedResume ? "" : readFileHeadLines(jsonlPath);

  let cwd: string;
  let resumeCmd: string;
  const shortId = resumeShortId(sessionId);
  const title =
    titleCache[sessionId] ||
    (jsonlContent ? extractSummaryTitle(jsonlContent) : "");
  const slug = title ? slugify(title) : "";

  if (isStoreOwnedResume) {
    // No local transcript to recover a cwd from (cursor/opencode keep it in their
    // own store); prefer an explicit override, else the conversation's recorded
    // project path, else $HOME.
    const projectPath =
      conversationId && syncServiceRef
        ? ((
            await syncServiceRef
              .getProjectInfo(conversationId)
              .catch(() => null)
          )?.project_path ?? undefined)
        : undefined;
    cwd =
      cwdOverride && fs.existsSync(cwdOverride)
        ? cwdOverride
        : projectPath && fs.existsSync(projectPath)
          ? projectPath
          : process.env.HOME || "/tmp";
  } else {
    // Resolve where to resume. A recorded transcript cwd we can't map to a local
    // checkout means refusing (mirrors start_session) — NOT $HOME, which would run
    // the agent in the wrong dir and mislabel the project as the home dir. Gemini
    // transcripts carry no cwd, so they have nothing to refuse on and keep $HOME.
    const recordedCwd =
      agentType === "codex"
        ? extractCodexCwd(jsonlContent) || undefined
        : agentType === "gemini"
          ? undefined
          : // grok's updates.jsonl carries no cwd — the sibling summary.json (info.cwd)
            // is authoritative, with the encoded dir name as fallback.
            agentType === "grok"
            ? grokSessionCwdFromTranscriptPath(jsonlPath)
            : // muse's date-sharded dirs carry no cwd — the log's own route_facts
              // record (extractMuseCwd) is authoritative.
              agentType === "muse"
              ? extractMuseCwd(jsonlContent) || undefined
              : // agy's transcript carries no cwd; conversation_summaries.db does.
                agentType === "antigravity"
                ? (await import("./antigravityLocal.js")).antigravitySessionCwd(
                    jsonlPath,
                    sessionId,
                  )
                : extractCwd(jsonlContent) || undefined;
    const resolvedCwd = await resumeHost().resolveResumeCwdOrRefuse({
      recordedCwd,
      cwdOverride,
      conversationId,
    });
    if (resolvedCwd) {
      cwd = resolvedCwd;
    } else if (agentType === "gemini" && !recordedCwd) {
      cwd = process.env.HOME || "/tmp";
    } else {
      await resumeHost().refuseResumeNoLocalCheckout(
        sessionId,
        conversationId,
        recordedCwd,
      );
      return false;
    }
  }

  // grok gets its configured args + permission flags on resume too: its
  // permission mode is a launch flag (never persisted in the session dir), so a
  // bare `grok --resume <id>` would re-enter Ask mode and park on TUI prompts
  // nobody can answer. getPermissionFlags already yields null when
  // agent_args.grok pins a mode, so the flags can't double up.
  // Per-session account twin of the effort fallback below: set from the
  // conversation row inside the claude branch, sourced on the resume line.
  let resumeAccountPrefix = "";
  // The account this resume actually runs on, for the OAuth refresh gate.
  let resumeAccount: string | undefined;
  let stableRulesFile: string | undefined;
  if (
    agentType === "antigravity" &&
    cwd &&
    (await import("./antigravityLocal.js")).ensureAntigravityFolderTrusted(cwd)
  ) {
    log(`antigravity folder trust granted on resume for ${cwd}`);
  }
  if (agentType === "grok") {
    if (cwd && ensureGrokFolderTrusted(cwd)) {
      log(`grok folder trust granted on resume for ${cwd}`);
    }
    try {
      stableRulesFile = await resumeHost().writeGrokStableRulesFile(
        config,
        cwd,
        undefined,
        sessionId,
        conversationId,
      );
    } catch (err) {
      log(
        `grok stable rules skipped on resume: ${err instanceof Error ? err.message : String(err)}`,
        "warn",
      );
    }
  }
  let providerSession = sessionId;
  const nonClaudeResumeCmd = buildNonClaudeResumeCommand(agentType, sessionId, {
    model: opts?.model,
    effort: opts?.effort,
    forkFromSessionId,
    stableRulesFile,
    args: getAgentArgs(config, agentType),
    permFlags: getPermissionFlags(agentType, config),
  });
  if (nonClaudeResumeCmd !== null) {
    // codex / gemini / cursor: a single self-contained resume invocation. The
    // Claude-only repair machinery below (UUID rewrite, JSONL relocation,
    // model/effort recovery) does NOT run for these — their transcripts and
    // session ids are their own.
    resumeCmd = nonClaudeResumeCmd;
  } else {
    ({
      resumeCmd,
      resumeId: providerSession,
      resumeAccountPrefix,
      resumeAccount,
    } = await buildClaudeResumeCommand({
      sessionId,
      cwd,
      jsonlPath,
      config,
      conversationId,
      permissionMode: opts?.permissionMode,
    }));
  }

  const tmuxSession = resumeTmuxName(agentType, sessionId, slug);

  // Check if this session already has a healthy agent running (avoid killing + recreating).
  // resolveLiveTmuxTarget probes the cached resume tmux, the original started session
  // (cc-<agent>-<convId>), this resume-named session, and any live process — reusing the
  // first with a live agent. The started-session probe is what prevents a force-resume of
  // an already-live started session from spawning a parallel cc-resume- tmux and splitting
  // delivery across two panes.
  const live = await resolveLiveTmuxTarget(
    conversationId,
    sessionId,
    agentType,
    tmuxSession,
  );
  if (await reuseLiveSession(live, agentType)) return true;
  if (refuseSecondCopy(live)) return false;

  let approval:
    | Awaited<
        ReturnType<
          typeof import("./execution/approval-launch.js").prepareTerminalApproval
        >
      >
    | undefined;
  let launched = false;
  try {
    await relocateForeignOccupant(tmuxSession, sessionId, agentType);
    await resumeHost().assertResumePaneReplaceable(tmuxSession);
    try {
      await resumeHost().tmuxExec(["kill-session", "-t", tmuxSession]);
    } catch {}

    try {
      await resumeHost().tmuxExec([
        "new-session",
        "-d",
        ...TMUX_SIZE_ARGS,
        "-s",
        tmuxSession,
        "-c",
        cwd,
      ]);
    } catch (createErr) {
      // The kill above just removed this name, so "duplicate session" can only mean
      // a CONCURRENT resume recreated it between the two calls. Typing our command
      // line into that pane would stack a second `claude --resume` on top of the one
      // already booting there, and returning false sends the caller into
      // reconstitution — rewriting the JSONL under a live boot. Yield to the other
      // resume instead: it owns the pane and reports its own readiness.
      const msg =
        createErr instanceof Error ? createErr.message : String(createErr);
      if (!msg.includes("duplicate session")) throw createErr;
      logDelivery(
        `Resume of ${shortId} yielding: tmux ${tmuxSession} was recreated by a concurrent resume`,
      );
      resumeSessionCache.set(sessionId, tmuxSession);
      return true;
    }
    await resumeHost().setTmuxSessionOption(
      tmuxSession,
      "@codecast_session_id",
      sessionId,
    );
    await resumeHost().setTmuxSessionOption(
      tmuxSession,
      "@codecast_agent_type",
      agentType,
    );
    if (conversationId)
      await resumeHost().setTmuxSessionOption(
        tmuxSession,
        "@codecast_conversation_id",
        conversationId,
      );
    if (agentType === "claude") {
      // Same gate registration as a fresh launch: a resumed claude holds the
      // active credential just as firmly (ct-49526).
      if (resumeAccount) {
        await resumeHost()
          .setTmuxSessionOption(
            tmuxSession,
            "@codecast_cc_account",
            resumeAccount,
          )
          .catch(() => {});
      }
      markClaudeSessionLive(tmuxSession, resumeAccount);
    }
    // A resume is a new process reading auth.json afresh, so it re-records the
    // account just like a fresh launch does.
    await resumeHost().stampCodexPaneAccount(
      agentType,
      tmuxSession,
      conversationId,
    );

    const sync = syncServiceRef;
    if (!sync) throw new Error("The approval policy needs a connection.");
    const { prepareTerminalApproval } =
      await import("./execution/approval-launch.js");
    approval = await prepareTerminalApproval(sync, {
      agent: agentType,
      cwd,
      providerSession,
      conversationId,
      unattended: false,
    });
    const launchLine = resumeLaunchLine({
      agentType,
      cwd,
      pane: tmuxSession,
      sessionId,
      resumeAccountPrefix,
      approvalEnv: approval.approvalEnv,
      resumeCmd: `${resumeCmd} ${approval.approvalFlags}`,
    });
    const releaseSpawn = await accountLifecycleGate.acquireResume(agentType);
    try {
      await resumeHost().typeIntoPane(tmuxSession, launchLine);
      launched = true;
      if (agentType === "claude") {
        await new Promise((resolve) =>
          setTimeout(resolve, CLAUDE_SPAWN_CREDENTIAL_GRACE_MS),
        );
      }
    } finally {
      releaseSpawn();
    }

    logDelivery(
      `Auto-resumed ${agentType} ${shortId} in tmux=${tmuxSession} cwd=${cwd} cmd=${resumeCmd}`,
    );

    // Register managed session early with "resuming" status — will transition to "connected" once prompt is visible
    resumeSessionCache.set(sessionId, tmuxSession);
    if (syncServiceRef && conversationId) {
      syncServiceRef
        .registerManagedSession(
          sessionId,
          process.pid,
          tmuxSession,
          conversationId,
        )
        .catch(logConvexFailure);
      syncServiceRef
        .updateSessionAgentStatus(conversationId, "resuming")
        .catch(logConvexFailure);
      resumeHost().stopManagedSessionHeartbeat(sessionId);
      resumeHost().ensureManagedSessionHeartbeat(sessionId);

      // Start tmux pane monitoring for Codex permission prompts
      if (agentType === "codex" && conversationId) {
        resumeHost().startCodexPermissionPoller(sessionId, tmuxSession);
      }
    }

    if (
      !(await awaitResumedAgentReady({
        sessionId,
        conversationId,
        agentType,
        tmuxSession,
        jsonlPath,
        shortId,
      }))
    )
      return false;

    log(`Auto-resumed ${agentType} session ${shortId}`);

    return true;
  } catch (err) {
    if (isDeliveryVerdict(err)) throw err;
    logDelivery(
      `Auto-resume EXCEPTION ${agentType} ${shortId}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  } finally {
    if (!launched && approval) {
      approval.hook?.close();
      await approval.end().catch(logConvexFailure);
    }
  }
}

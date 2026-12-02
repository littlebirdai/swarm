import { disclaimPrefix } from "./disclaim-prefix.js";
import * as path from "path";
import * as fs from "fs";
import type { AgentClientId } from "@codecast/agent-clients/agentClients";
import {
  resumeTmuxName,
  rewriteSubagentJsonlToUuid,
  removeForkArtifactJsonl,
  resumeModelFlagFromFile,
  resumeEffortFlagFromFile,
  chooseClaudeAutoTrim,
} from "./resumeCommand.js";
import { log, logConvexFailure, logDelivery } from "./daemon-log.js";
import { shortId } from "./sessionProcessMatcher.js";
import { launchTokenLedger } from "./launchToken.js";
import {
  resumeSessionCache,
  unresumableConversations,
  fatalPaneSince,
  resumeFatalReasons,
} from "./resume-state.js";
import { sessionProcessCache } from "./transcript-pass-state.js";
import { isTmuxSessionMissingError } from "./tmux.js";
import { type Config, getAgentArgs } from "./config/types.js";
import {
  assertApprovalLaunchFlags,
  launchBinary,
  claudePermissionFlagsFor,
} from "./launchCommand.js";
import { shellArg } from "./shellQuote.js";
import {
  findSessionFile,
  awaitRecentSessionFile,
  learnSessionFile,
} from "./session-file-index.js";
import { claudeProjectDirName } from "./projectPathResolver.js";
import {
  launchAccountPrefix,
  activeProfileName,
  ACCOUNT_LAUNCH_UNSET,
} from "./ccAccounts.js";
import { buildResumeEnvPrefix } from "./resume-live-target.js";
import { providerKeySourcePrefix } from "./providerKeyLaunch.js";
import type { SessionFileInfo } from "./daemon-commands/dependencies.js";
import {
  fetchExport,
  hasResumableMessages,
  generateCodexJsonl,
  writeCodexSession,
  generateGrokSession,
  writeGrokSession,
  generatePiSession,
  piSessionFilePath,
  generateClaudeCodeJsonl,
  writeClaudeCodeSession,
} from "./jsonlGenerator.js";
import { writeRebuiltDeltaTranscript } from "./delta-transcript-pass.js";
import { rebuildOpencodeSession } from "./gemini-opencode-transcript-pass.js";
import {
  rebuiltSessionFile,
  resumeReadinessPollMs,
  heldFatal,
  classifyClaudeResumeFatalReason,
} from "./resume-transcript-rules.js";
import {
  glyphlessPromptPattern,
  isCodexUpdateDialog,
  isAgentLoginScreen,
  livenessFromTmuxState,
  classifyTmuxLiveState,
} from "./tmuxPaneState.js";
import {
  signedOutError,
  holdScreen,
  InputBlockedError,
  isDeliveryVerdict,
  inputGuard,
} from "./pane-input-guard.js";
import { parseInteractivePrompt } from "./interactivePrompt.js";
import {
  paneContentAfterLaunchEcho,
  extractTmuxLiveRegion,
} from "./pane-transcript-probes.js";
import { authorizesTeardown } from "@codecast/sessions/liveness";
import { defaultConfigDir } from "./config/configDir.js";
import { resumeHost } from "./resume-host.js";

const CONFIG_DIR = defaultConfigDir();

/**
 * The resume tmux for `sessionId` is about to be killed and recreated. If it is
 * occupied by ANOTHER session's live agent (resolveLiveTmuxTarget refused it as
 * foreign), that agent is a squatter in a name that will now be reused: move it
 * to the tmux name its own session resolves to, so its own deliveries keep
 * reaching it and its terminal shows the right session. If that name is already
 * live, the squatter is a second instance of that session writing the same
 * transcript — the kill below is the right end for it, so just say so.
 */
export async function relocateForeignOccupant(
  tmuxSession: string,
  sessionId: string,
  agentType: AgentClientId,
): Promise<void> {
  const syncServiceRef = resumeHost().syncServiceRef();
  try {
    const { stdout } = await resumeHost().tmuxExec(
      ["list-panes", "-t", tmuxSession, "-F", "#{pane_pid}"],
      { timeout: 3000, killSignal: "SIGKILL" },
    );
    const panePid = parseInt(stdout.trim().split("\n")[0] ?? "", 10);
    if (isNaN(panePid)) return;
    const agentPid = await resumeHost().findAgentPidInTree(panePid);
    if (agentPid === null) return;
    const occupant = await resumeHost().processDeclaredSession(agentPid);
    if (!occupant || occupant === sessionId) return;
    const home = resumeTmuxName(agentType, occupant);
    let homeLive = false;
    try {
      await resumeHost().tmuxExec(["has-session", "-t", home], {
        timeout: 3000,
        killSignal: "SIGKILL",
      });
      homeLive =
        (await resumeHost().tmuxAgentLiveness(home, occupant)) !== false;
    } catch {}
    if (homeLive) {
      log(
        `[IDENTITY] tmux ${tmuxSession} hosts a second instance of ${shortId(occupant)} (pid=${agentPid}); ${home} is already live — letting the recreate kill it`,
      );
      return;
    }
    try {
      await resumeHost().tmuxExec(["kill-session", "-t", home]);
    } catch {}
    await resumeHost().tmuxExec(["rename-session", "-t", tmuxSession, home]);
    // The occupant's launch moves with it: its token now fences `home`, and the
    // name it left is retired, so an orphan still posting under the old name is
    // dropped instead of speaking for the session that takes the name next.
    launchTokenLedger().relocatePane(tmuxSession, home);
    await resumeHost().setTmuxSessionOption(
      home,
      "@codecast_session_id",
      occupant,
    );
    resumeSessionCache.set(occupant, home);
    sessionProcessCache.delete(occupant);
    const occupantConv = resumeHost().readConversationCache()[occupant];
    if (syncServiceRef && occupantConv) {
      syncServiceRef
        .registerManagedSession(occupant, agentPid, home, occupantConv)
        .catch(logConvexFailure);
    }
    log(
      `[IDENTITY] tmux ${tmuxSession} hosted ${shortId(occupant)} (pid=${agentPid}), not ${shortId(sessionId)} — renamed it to ${home}`,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // No such tmux is the ordinary case (nothing to relocate), its server gone included; only a real failure is worth a line.
    if (!isTmuxSessionMissingError(err)) {
      log(
        `[IDENTITY] relocate check for ${tmuxSession} failed: ${msg.slice(0, 160)}`,
      );
    }
  }
}

/**
 * The command line that resumes a Claude session, with the account it runs under.
 * Puts the transcript where `claude --resume` looks for it first (a UUID copy for
 * a non-UUID id, the resume cwd's project dir), so a caller launching it anywhere
 * (a tmux pane, a herdr tab) gets the same flags a resume always carries.
 */
export async function buildClaudeResumeCommand(a: {
  sessionId: string;
  cwd: string;
  jsonlPath: string;
  config: Config | null;
  conversationId?: string;
  permissionMode?: string;
  /** Run on the machine's keychain login whatever the session is pinned to: no account prefix. For a launch whose shell cannot read the stores a pin points at (a herdr tab cannot read the fleet store's keychain item). */
  keychain?: boolean;
}): Promise<{
  resumeCmd: string;
  resumeId: string;
  resumeAccountPrefix: string;
  resumeAccount: string | undefined;
  displacedAccount?: string;
}> {
  const syncServiceRef = resumeHost().syncServiceRef();
  const { sessionId, cwd, jsonlPath, config, conversationId } = a;
  const configuredArgs =
    getAgentArgs(config, "claude")?.split(/\s+/).filter(Boolean) ?? [];
  assertApprovalLaunchFlags("claude", configuredArgs, "agent_args.claude");
  const extraFlags = configuredArgs.map(shellArg).join(" ");
  let resumeId = sessionId;
  let resumeJsonlPath = jsonlPath;
  try {
    const rewrite = rewriteSubagentJsonlToUuid(sessionId, jsonlPath);
    if (rewrite.rewrote) {
      log(
        `Copied non-UUID session ${sessionId} to resumable UUID ${rewrite.resumeId}`,
      );
      resumeId = rewrite.resumeId;
      if (rewrite.newJsonlPath) resumeJsonlPath = rewrite.newJsonlPath;
      // Remap all caches so subsequent lookups use the new UUID
      if (conversationId) {
        resumeHost().rebindConversationSession(
          sessionId,
          rewrite.resumeId,
          conversationId,
        );
      }
      // A fork-artifact source must go immediately: the remap above just
      // unmapped it, and the sync watcher processes new files within
      // ~500ms — left behind, it gets rediscovered as an unknown session
      // and minted a frozen doppelgänger conversation.
      if (removeForkArtifactJsonl(sessionId, jsonlPath)) {
        log(
          `Removed fork artifact JSONL for ${sessionId.slice(0, 28)} after UUID copy`,
        );
      }
    }
  } catch (err) {
    log(
      `Failed to copy session for UUID resume: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  // Guarantee the session JSONL lives under the slug of the cwd we're about to
  // resume in. findSessionFile() searches *every* project dir, so it can return
  // a copy written under another machine's path (e.g. a fork whose origin was
  // /Users/<other>/...). `claude --resume` only scans its own cwd's project dir,
  // so relocate the file there or Claude reports "No conversation found with
  // session ID" and crashes. This also self-heals stale wrong-dir JSONLs left by
  // earlier runs.
  try {
    const resumeFile = findSessionFile(resumeId);
    if (resumeFile) {
      const cwdProjectDir = path.join(
        process.env.HOME || "",
        ".claude",
        "projects",
        claudeProjectDirName(cwd),
      );
      const desiredPath = path.join(cwdProjectDir, `${resumeId}.jsonl`);
      if (path.resolve(resumeFile.path) !== path.resolve(desiredPath)) {
        fs.mkdirSync(cwdProjectDir, { recursive: true });
        fs.copyFileSync(resumeFile.path, desiredPath);
        log(
          `Relocated session ${resumeId.slice(0, 8)} JSONL into resume cwd dir (${cwd})`,
        );
      }
    }
  } catch (err) {
    log(
      `Failed to relocate session JSONL for ${resumeId.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  // Override the recorded model with its short alias so the resume never lands
  // on a retired pinned snapshot. Scans the file itself, not the small head
  // window read above — the first assistant line (where the model field first
  // appears) can sit well past it. Reads the UUID copy when one was made:
  // the fork-artifact source is deleted above.
  const modelFlag = resumeModelFlagFromFile(resumeJsonlPath, extraFlags);
  // Effort twin: transcript switch echoes win; else the conversation row
  // (a session launched with --effort that never switched in-session leaves
  // no transcript trace, so without this a restart silently drops it).
  let effortFlag = resumeEffortFlagFromFile(resumeJsonlPath, extraFlags);
  // One row read serves both fallbacks: effort (above) and the per-session
  // account. The account has no transcript echo at all — CLAUDE_CODE_OAUTH_TOKEN
  // is read at process start — so without this a restart lands the session on
  // the keychain login (verified 2026-09-01: `/status` flips from
  // "Auth token: CLAUDE_CODE_OAUTH_TOKEN" to "Login method: Claude Max account").
  const convInfo =
    conversationId && syncServiceRef
      ? await syncServiceRef.getProjectInfo(conversationId).catch(() => null)
      : null;
  if (!effortFlag && !/(^|\s)--effort(\s|=)/.test(extraFlags)) {
    const convEffort = convInfo?.effort;
    if (convEffort && /^[a-z]+$/.test(convEffort))
      effortFlag = ` --effort ${convEffort}`;
  }
  // The pin is the SERVER's answer, not the raw row: a session parked on a
  // limit under a spent account's token would otherwise re-source that
  // token on every resume (accountSwitch.pinForResume rewrites such a pin
  // to the account this device continues on). The raw read is the fallback.
  const resumePin =
    conversationId && syncServiceRef
      ? await syncServiceRef.pinForResume(conversationId)
      : null;
  // No pin at all = the fleet store, else the launch profile after a token
  // switch, else the keychain: the same rule as a fresh launch.
  const pinnedAccount = resumePin
    ? (resumePin.cc_account ?? undefined)
    : (convInfo?.cc_account ?? undefined);
  // An empty prefix means the pin did not resolve to a launch file, so this
  // resume lands on the keychain login after all — and then it DOES hold the
  // credential the refresh gate protects. Attribute what happens, not what
  // was asked for.
  const { prefix: resumeAccountPrefix, account: resumeAccount } =
    launchAccountPrefix(pinnedAccount, log);
  const resumeCmd = `${launchBinary("claude", { warn: log })} --resume ${resumeId}${modelFlag}${effortFlag} ${claudePermissionFlagsFor(a.permissionMode, config)} ${extraFlags}`;
  if (a.keychain) {
    // The active profile already runs on the keychain, so only another account is displaced.
    const displacedAccount =
      resumeAccount !== undefined && resumeAccount !== activeProfileName()
        ? resumeAccount
        : undefined;
    return {
      resumeCmd,
      resumeId,
      resumeAccountPrefix: ACCOUNT_LAUNCH_UNSET,
      resumeAccount: undefined,
      displacedAccount,
    };
  }
  return { resumeCmd, resumeId, resumeAccountPrefix, resumeAccount };
}

/**
 * The shell line that starts a resume: account, provider key, TCC disclaimer and the
 * `env` prefix (see buildResumeEnvPrefix: strips CLAUDECODE, and for Claude keeps the
 * "Resume from summary?" prompt from wedging an unattended resume) in front of the
 * resume command. Issues the launch token that fences `pane`'s hook posts, so it
 * runs once per launch, after any kill that retires that pane. The `env` prefix is
 * what keeps the disclaimer's plain-argv exec contract.
 */
export function resumeLaunchLine(a: {
  agentType: AgentClientId;
  cwd: string;
  pane: string;
  sessionId: string;
  resumeAccountPrefix: string;
  approvalEnv?: string;
  resumeCmd: string;
}): string {
  const env = buildResumeEnvPrefix(
    a.agentType,
    a.cwd,
    launchTokenLedger().issue(a.pane, a.sessionId),
    { effortSet: /(^|\s)--effort\s/.test(a.resumeCmd) },
  );
  return `${a.resumeAccountPrefix}${providerKeySourcePrefix(a.agentType, CONFIG_DIR)}${disclaimPrefix()}${env}${a.approvalEnv ?? ""} ${a.resumeCmd}`;
}

export async function reconstituteResumeTranscript(input: {
  sessionId: string;
  conversationId: string;
  siteUrl: string;
  authToken: string;
  cwdOverride: string | undefined;
  agentTypeHint: AgentClientId | undefined;
  isStoreOwnedResume: boolean;
}): Promise<{ sessionId: string; sessionFile: SessionFileInfo | null } | null> {
  const {
    sessionId,
    conversationId,
    siteUrl,
    authToken,
    cwdOverride,
    agentTypeHint,
    isStoreOwnedResume,
  } = input;
  const data = await fetchExport(siteUrl, authToken, conversationId);
  if (!hasResumableMessages(data)) {
    logDelivery(
      `Reconstitution skipped for ${sessionId.slice(0, 8)}: conversation has no resumable messages`,
    );
    unresumableConversations.add(conversationId);
    return null;
  }
  const reconAgentType =
    agentTypeHint ||
    (data.conversation.agent_type === "codex" ? "codex" : undefined) ||
    "claude";
  // The transcript is written under the same cwd the resume will run in:
  // Claude indexes a session by the slug of its cwd
  // (~/.claude/projects/<cwd-slug>/<sessionId>.jsonl), so a JSONL under any
  // other directory makes `claude --resume` report "No conversation found".
  const reconCwd = await resumeHost().regenerationCwd(data, cwdOverride);
  if (!reconCwd) {
    logDelivery(
      `Reconstitution refused for ${sessionId.slice(0, 8)}: no local checkout for ${data.conversation.project_path ?? "<no project path>"}`,
    );
    await resumeHost().refuseResumeNoLocalCheckout(
      sessionId,
      conversationId,
      data.conversation.project_path ?? undefined,
    );
    return null;
  }
  let jsonl = "";
  let reconId: string;
  let result: { sessionId: string; filePath: string };
  if (reconAgentType === "codex") {
    ({ jsonl, sessionId: reconId } = generateCodexJsonl(data, {
      sessionId,
      cwd: reconCwd,
    }));
    result = writeCodexSession(jsonl, reconId);
  } else if (reconAgentType === "grok") {
    // grok's bundle lives under the cwd's own directory; a synthetic
    // `forked-…` key is not a UUID grok accepts, so the writer mints one.
    const files = generateGrokSession(data, {
      tailMessages: chooseClaudeAutoTrim(data),
      cwd: reconCwd,
    });
    reconId = files.sessionId;
    result = writeGrokSession(files);
  } else if (reconAgentType === "pi") {
    const pi = generatePiSession(data, {
      tailMessages: chooseClaudeAutoTrim(data),
      cwd: reconCwd,
    });
    reconId = pi.sessionId;
    const piPath = piSessionFilePath(pi.cwd, pi.sessionId);
    await writeRebuiltDeltaTranscript("pi", pi.jsonl, piPath, pi.sessionId);
    result = { sessionId: pi.sessionId, filePath: piPath };
  } else if (reconAgentType === "opencode") {
    const sesId = await rebuildOpencodeSession(data, reconCwd);
    if (!sesId) {
      logDelivery(
        `Cannot rebuild ${sessionId.slice(0, 8)} as opencode: serve sidecar unavailable`,
      );
      return null;
    }
    reconId = sesId;
    result = { sessionId: sesId, filePath: "" };
  } else {
    const tailMessages = chooseClaudeAutoTrim(data);
    ({ jsonl, sessionId: reconId } = generateClaudeCodeJsonl(data, {
      tailMessages,
      sessionId,
      cwd: reconCwd,
    }));
    result = writeClaudeCodeSession(jsonl, reconId, reconCwd);
  }
  logDelivery(
    `Reconstituted ${sessionId.slice(0, 8)} (${data.messages.length} msgs)`,
  );
  if (conversationId && reconId !== sessionId) {
    resumeHost().rebindConversationSession(sessionId, reconId, conversationId);
  } else if (conversationId) {
    resumeHost().mapSessionToConversation(sessionId, conversationId);
  }
  const sessionFile = rebuiltSessionFile(
    await awaitRecentSessionFile(reconId),
    result.filePath,
    reconAgentType,
    fs.existsSync,
  );
  if (sessionFile) learnSessionFile(reconId, sessionFile);
  if (!sessionFile && !isStoreOwnedResume) {
    logDelivery(
      `Reconstituted file not found at expected path: ${result.filePath}`,
    );
    return null;
  }
  return { sessionId: reconId, sessionFile };
}

export async function awaitResumedAgentReady(input: {
  sessionId: string;
  conversationId: string | undefined;
  agentType: AgentClientId;
  tmuxSession: string;
  jsonlPath: string;
  shortId: string;
}): Promise<boolean> {
  const syncServiceRef = resumeHost().syncServiceRef();
  const {
    sessionId,
    conversationId,
    agentType,
    tmuxSession,
    jsonlPath,
    shortId,
  } = input;
  // Poll for agent readiness - check every 250ms, bail on fatal errors
  // Must see the input prompt (❯ for Claude, › for Codex) to know the TUI is ready
  const fatalErrors = [
    "cannot be launched inside another",
    "command not found",
    "No such file or directory",
    "Session not found",
    "No conversation found",
    "is not an object",
    "ENOENT",
  ];
  // The glyph-prompt clients settle on ❯/›; the GLYPHLESS_PROMPT_CLIENTS
  // (opencode's footer, pi's box + status bar, grok's persistent-glyph
  // composer) watch their registry readiness patterns instead — one lookup,
  // not a per-client ternary, so a new registry client is never silently
  // classified with claude's glyphs.
  const promptPattern = glyphlessPromptPattern(agentType) ?? /[❯›]/;
  // Scale readiness poll based on JSONL file size — large sessions take much longer to resume
  let jsonlSize = 0;
  try {
    jsonlSize = fs.statSync(jsonlPath).size;
  } catch {}
  const maxPollMs = resumeReadinessPollMs(jsonlSize);
  const startTime = Date.now();
  let ready = false;

  // Deadline, not an iteration count. The old `maxPollMs / 250` loop assumed a
  // capture-pane was free; each one actually costs 150-800ms depending on how
  // many panes the tmux server holds, so a nominal 30s budget burned 128s of
  // wall clock on a busy box (70+ panes here). That overrun is what pushed a
  // single resume past the in-flight guard and let a second one collide with it.
  while (Date.now() - startTime < maxPollMs) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    try {
      const { stdout: paneContent } = await resumeHost().tmuxExec([
        "capture-pane",
        "-p",
        "-J",
        "-t",
        tmuxSession,
        "-S",
        "-20",
      ]);
      if (isCodexUpdateDialog(paneContent)) {
        await resumeHost().tmuxExec(["send-keys", "-t", tmuxSession, "Escape"]);
        continue;
      }
      if (isAgentLoginScreen(paneContent))
        throw signedOutError(agentType, holdScreen(paneContent));
      if (parseInteractivePrompt(paneContent, true)) {
        throw new InputBlockedError("terminal is waiting for a human answer");
      }
      // Scan only output below the echoed launch command — shell rc noise
      // above it must not read as an agent crash (see paneContentAfterLaunchEcho).
      const agentPane = paneContentAfterLaunchEcho(paneContent);
      if (
        heldFatal(
          fatalPaneSince,
          tmuxSession,
          fatalErrors.some((e) => agentPane.includes(e)) ? "fatal" : "booting",
          Date.now(),
        ) === "fatal"
      ) {
        const fatalReason =
          agentType === "claude"
            ? classifyClaudeResumeFatalReason(agentPane)
            : null;
        if (fatalReason) {
          resumeFatalReasons.set(sessionId, fatalReason);
        }
        logDelivery(
          `Auto-resume FATAL for ${shortId}: agent crashed. Pane: ${agentPane.slice(0, 300)}`,
        );
        try {
          await resumeHost().tmuxExec(["kill-session", "-t", tmuxSession]);
        } catch {}
        return false;
      }
      // The resume exited straight back to a bare shell (Claude prints "Resume this
      // session with: …" on exit; a failed launch leaves a shell command-not-found).
      // This is the failure that produced "SESSION_EXITED: agent has exited" — the
      // old poll didn't recognize it, waited the full window, then pasted into the
      // dead shell. Detect it and abort fast WITHOUT recording a fatal reason: a
      // bare-shell exit is transient (an identical resume succeeds moments later once
      // any prior holder is gone), so the delivery loop's short-cooldown retry path
      // takes over instead of locking the session for 5 minutes.
      if (
        authorizesTeardown(
          livenessFromTmuxState(
            classifyTmuxLiveState(extractTmuxLiveRegion(agentPane)),
          ),
        )
      ) {
        await resumeHost().assertResumePaneReplaceable(tmuxSession);
        logDelivery(
          `Auto-resume EXITED for ${shortId}: resume dropped to a bare shell, aborting (transient). Pane: ${agentPane.slice(-200)}`,
        );
        try {
          await resumeHost().tmuxExec(["kill-session", "-t", tmuxSession]);
        } catch {}
        return false;
      }
      if (
        promptPattern.test(agentPane) &&
        (await resumeHost().isTmuxAgentAlive(tmuxSession))
      ) {
        // A bare ❯/› also renders as the cursor of a blocking selection menu (e.g. Claude's
        // "Resume from summary?" prompt). Matching that would publish a false "connected" while
        // the agent is frozen awaiting a choice. Keep polling until the menu clears. Only guard
        // against option menus (isConfirmation false) — "press enter to continue" warnings are
        // cleared by the Escape pass below, so they must not block readiness here.
        const blockingMenu = parseInteractivePrompt(paneContent);
        if (blockingMenu && !blockingMenu.isConfirmation) {
          continue;
        }
        resumeFatalReasons.delete(sessionId);
        logDelivery(
          `Agent ${shortId} ready (prompt visible) after ${Date.now() - startTime}ms`,
        );
        ready = true;
        break;
      }
    } catch (err) {
      if (isDeliveryVerdict(err)) throw err;
    }
  }
  if (!ready) {
    const alive = await resumeHost().isTmuxAgentAlive(tmuxSession);
    if (!alive) {
      await resumeHost().assertResumePaneReplaceable(tmuxSession);
      logDelivery(
        `Agent ${shortId} startup timed out after ${Date.now() - startTime}ms and agent is not alive, marking stopped`,
      );
      try {
        await resumeHost().tmuxExec(["kill-session", "-t", tmuxSession]);
      } catch {}
      resumeSessionCache.delete(sessionId);
      resumeHost().stopManagedSessionHeartbeat(sessionId);
      if (syncServiceRef && conversationId) {
        resumeHost().sendAgentStatus(
          syncServiceRef,
          conversationId,
          sessionId,
          "stopped",
        );
      }
      return false;
    }
    logDelivery(
      `Agent ${shortId} startup timed out after ${Date.now() - startTime}ms (max=${maxPollMs}ms, jsonl=${Math.round(jsonlSize / 1024)}KB) but agent process alive, proceeding`,
    );
  }

  // Transition to "connected" only when we actually saw the input prompt. On a timeout-but-alive
  // resume we don't know the agent is interactive yet, so leave it "resuming" — the next hook event
  // (working/idle) will correct it. Reporting "connected" prematurely is exactly the false-live
  // signal that lets the web watchdog escalate to a destructive kill+restart.
  if (ready && syncServiceRef && conversationId) {
    syncServiceRef
      .updateSessionAgentStatus(conversationId, "connected")
      .catch(logConvexFailure);
  }

  // Dismiss startup warnings (model mismatch, rate limit) before injection
  // These warnings block the prompt -- send Escape then Enter to clear them
  try {
    const { stdout: preInjectPane } = await resumeHost().tmuxExec([
      "capture-pane",
      "-p",
      "-J",
      "-t",
      tmuxSession,
      "-S",
      "-15",
    ]);
    const warningPatterns =
      /⚠|recorded with model|weekly limit|Update available|Press enter to continue/;
    if (warningPatterns.test(preInjectPane)) {
      await inputGuard(
        async () =>
          (
            await resumeHost().tmuxExec([
              "capture-pane",
              "-p",
              "-J",
              "-t",
              tmuxSession,
              "-S",
              "-80",
            ])
          ).stdout,
      )();
      logDelivery(`Clearing startup warnings for ${shortId} before injection`);
      await resumeHost().tmuxExec(["send-keys", "-t", tmuxSession, "Escape"]);
      await new Promise((resolve) => setTimeout(resolve, 300));
      // Wait for the prompt to appear after clearing warnings
      for (let w = 0; w < 20; w++) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        try {
          const { stdout: cleared } = await resumeHost().tmuxExec([
            "capture-pane",
            "-p",
            "-J",
            "-t",
            tmuxSession,
            "-S",
            "-5",
          ]);
          if (promptPattern.test(cleared.split("\n").slice(-3).join("\n")))
            break;
        } catch {}
      }
    }
  } catch (err) {
    if (isDeliveryVerdict(err)) throw err;
  }
  return true;
}

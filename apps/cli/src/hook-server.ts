import {
  sessionProcessCache,
  lastHookStatus,
} from "./transcript-pass-state.js";
import {
  resumeSessionCache,
  accountLifecycleGate,
  CLAUDE_SPAWN_CREDENTIAL_GRACE_MS,
} from "./resume-state.js";
import { resolveLiveTmuxTarget } from "./resume-live-target.js";
import { buildClaudeResumeCommand, resumeLaunchLine } from "./resume-launch.js";
import { subagentActiveAgoMs } from "./subagent-links.js";
import { readFileHeadLines } from "./transcript-file-head.js";
import * as fs from "fs";
import * as http from "http";
import { deviceId } from "./remote/device.js";
import { markClaudeSessionLive } from "./ccLiveGate.js";
import { FLEET_GATE_ACCOUNT } from "./ccAccounts.js";
import { extractCwd, extractSummaryTitle } from "./parser.js";
import { refreshKnownVault } from "./known-value-redaction.js";
import { VAULT_REFRESH_PATH } from "./secrets/redaction-source.js";
import { herdrSocketPaths, openHerdrTab } from "./herdr.js";
import {
  HERD_TAKE_PATH,
  abortableWait,
  closeHerdrPane,
  pollUntilUp,
  serveHerdTake,
  takeBusy,
  type HerdTakeDeps,
} from "./herdTake.js";
import {
  attachTerminalServer,
  authorizeLocalRequest,
  handleTerminalHttp,
  type TerminalServerOptions,
} from "./terminal/terminalServer.js";
import { hookPortFile, listenOnSavedPort } from "./loopbackIdentity.js";
import { hookBearerToken, hookTokenMatches } from "./hookIdentity.js";
import { startTerminalMaintenance } from "./terminal/daemon-bridge.js";
import { attachWatchServer } from "./browser/watchServer.js";
import { handleBrowserFocusHttp } from "./browser/focusHttp.js";
import { handleNotificationHttp } from "./notificationDelivery.js";
import { handleFsBrowseHttp } from "./fs/browseHttp.js";
import { handleMemoryHttp } from "./memory/memoryServer.js";
import { handleEvalsHttp } from "./evals/evalsServer.js";
import { startFocusSentinel } from "./browser/focusSentinel.js";
import {
  attachVaultServer,
  handleVaultHttp,
  vaultWatchHub,
  type VaultServerOptions,
} from "./vault/vaultServer.js";
import { VaultMirror, httpMirrorTransport } from "./vault/vaultMirror.js";
import {
  isCodecastCreatedTmuxName,
  isValidResumeSessionId,
  resumeShortId,
  resumeTmuxName,
} from "./resumeCommand.js";
import { defaultConfigDir } from "./config/configDir.js";
import { readTitleCache } from "./titleCache.js";
import { log, logWarn } from "./daemon-log.js";
import { findSessionFile } from "./session-file-index.js";
import { readFileTailAsync } from "./transcript-turn-status.js";
import { hookServerHost } from "./hook-server-host.js";
import {
  terminalToken,
  handleHookIngressHttp,
  daemonHookIngressDeps,
  readHookBody,
  admitHookIngress,
  refuseHookIngress,
  loadHookIdentities,
  setHookServerPort,
  hookServerPort,
} from "./hook-status-ingress.js";
import {
  SETTLE_STATUSES_WITH_TASKS,
  hasOpenBackgroundWork,
} from "./agent-status-send.js";

const CONFIG_DIR = defaultConfigDir();

// Resolves with the real port the moment the server is listening. Anything
// that would otherwise answer port 0 waits on this instead. Never rejected,
// so an unresolved promise in a test that imports daemon.ts stays inert.
let resolveHookListening: (port: number) => void = () => {};

export const hookListening = new Promise<number>((resolve) => {
  resolveHookListening = resolve;
});

let terminalServerHandle: { close(): void } | null = null;

let vaultServerHandle: { close(): void } | null = null;

let watchServerHandle: { close(): void } | null = null;

let vaultMirror: VaultMirror | null = null;

function terminalServerOptions(): TerminalServerOptions {
  return {
    token: terminalToken(),
    log,
    onInput: hookServerHost().observePaneInput,
  };
}

// The vault routes ride the same loopback server and the same persisted token;
// they only additionally need to know where the vault registry lives.
function vaultServerOptions(): VaultServerOptions {
  return { ...terminalServerOptions(), configDir: CONFIG_DIR };
}

// Remote mirror pusher. Opt-in per vault and off by default, so on a machine
// where nobody ran `swarm vault mirror --on` this starts, finds nothing, and
// costs nothing. It subscribes to the SAME watch hub the browser uses rather
// than opening a second watcher on the same tree.
function startVaultMirror(): void {
  const siteUrl = hookServerHost().getSiteUrl();
  const token = hookServerHost().getAuthToken();
  if (!siteUrl || !token) return;

  vaultMirror = new VaultMirror({
    configDir: CONFIG_DIR,
    deviceId: deviceId(),
    transport: httpMirrorTransport(siteUrl, token),
    // Subscribing also keeps the vault's watcher warm, which is exactly right:
    // a mirrored vault is being watched on the user's behalf whether or not a
    // browser tab happens to be open on it.
    watch: (vault, onChange) =>
      vaultWatchHub()?.subscribe(vault, onChange) ?? (() => {}),
    log,
  });
  vaultMirror.start();
}

/** The launch-ledger pane name of a session's herdr copy: not a tmux session name, since the copy has no surface in tmux. */
const herdrPaneName = (sessionId: string): string =>
  `herdr-${resumeShortId(sessionId)}`;

/** What a Claude hook reports once a turn has ended. */
const HOOK_IDLE_STATUSES: ReadonlySet<string> = new Set([
  ...SETTLE_STATUSES_WITH_TASKS,
  "stopped",
]);

/** `lastHookStatus` for a test to seed. */
export const herdTakeForTests = { lastHookStatus };

export function herdTakeDeps(
  transcriptPath: (sessionId: string) => string | undefined = (id) =>
    findSessionFile(id)?.path,
): HerdTakeDeps {
  return {
    agentType: hookServerHost().detectSessionAgentType,
    liveTarget: async (sessionId) => {
      const live = await resolveLiveTmuxTarget(
        hookServerHost().readConversationCache()[sessionId],
        sessionId,
        "claude",
        resumeTmuxName("claude", sessionId),
      );
      return { tmuxTarget: live.tmuxTarget, proc: live.proc };
    },
    // The hook's own last report decides, not the status the pane reconciler publishes (see takeBusy). A subagent
    // counts while it was active within the hibernation quiet window; subagentActiveAgoMs counts up forever once
    // one has run, and NaN (coverage lost) is not busy.
    busy: (sessionId) => {
      const hook = lastHookStatus.get(sessionId)?.status;
      const transcript = transcriptPath(sessionId);
      return takeBusy({
        turnUnderway: hook && !HOOK_IDLE_STATUSES.has(hook) ? hook : undefined,
        backgroundWork: hasOpenBackgroundWork(sessionId),
        subagentAgoMs: subagentActiveAgoMs(sessionId),
        tail: async () =>
          transcript
            ? await readFileTailAsync(transcript, 256 * 1024).catch(() => null)
            : null,
      });
    },
    wait: abortableWait,
    killRefusal: async (tmuxSession) => {
      if (
        !hookServerHost().validateTmuxTarget(tmuxSession) ||
        !isCodecastCreatedTmuxName(tmuxSession)
      )
        return `tmux ${tmuxSession} was not created by codecast; not killing it`;
      // A session's own tmux server dies whole (kill-server), so anything else codecast runs on it dies too.
      const { server } =
        await hookServerHost().tmuxSessionReapPlan(tmuxSession);
      if (!server) return null;
      const { stdout } = await hookServerHost()
        .tmuxExec(["-L", server, "list-sessions", "-F", "#{session_name}"], {
          timeout: 3000,
          killSignal: "SIGKILL",
        })
        .catch(() => ({ stdout: "" }));
      const others = stdout
        .split("\n")
        .filter(
          (name) =>
            name && name !== tmuxSession && isCodecastCreatedTmuxName(name),
        );
      return others.length
        ? `tmux server ${server} also hosts ${others.join(", ")}; stopping it would take them down`
        : null;
    },
    prepareLaunch: async (sessionId) => {
      const sessionFile = findSessionFile(sessionId);
      if (!sessionFile)
        throw new Error("no transcript for the session on this machine");
      const jsonlContent = readFileHeadLines(sessionFile.path);
      const cwd = await hookServerHost().resolveResumeCwdOrRefuse({
        recordedCwd: extractCwd(jsonlContent) || undefined,
        conversationId: hookServerHost().readConversationCache()[sessionId],
      });
      if (!cwd) throw new Error("no local checkout for the session's project");
      return {
        cwd,
        label:
          readTitleCache()[sessionId] ||
          extractSummaryTitle(jsonlContent) ||
          resumeShortId(sessionId),
      };
    },
    kill: async (tmuxSession, sessionId) => {
      // Forgotten before the kill: a health check that read the cache earlier must not find a dead pane and
      // reconstitute over the transcript, and the tmux placement must not be re-registered with the server.
      resumeSessionCache.delete(sessionId);
      hookServerHost()
        .sessionProcessService()
        .clearCachedSessionSync(sessionId);
      sessionProcessCache.delete(sessionId);
      // The kill ends the tmux copy's hold on the login; the herdr copy takes it over from here, and the
      // process scan (unstampedClaudeHolders) keeps counting it once it runs.
      markClaudeSessionLive(herdrPaneName(sessionId));
      await hookServerHost().killTmuxSessionAndTree(tmuxSession, "herd take");
    },
    // On the keychain login, as a claude started by hand in the pane: a herdr shell cannot read the fleet store's
    // keychain item (errSecInteractionNotAllowed), so a pinned or fleet account would start "Not logged in".
    // The live gate already holds the keychain login for this copy (see kill), so nothing is re-marked here.
    buildLine: async (sessionId, cwd) => {
      const sessionFile = findSessionFile(sessionId);
      if (!sessionFile)
        throw new Error("no transcript for the session on this machine");
      const built = await buildClaudeResumeCommand({
        sessionId,
        cwd,
        jsonlPath: sessionFile.path,
        config: hookServerHost().readConfig(),
        conversationId: hookServerHost().readConversationCache()[sessionId],
        keychain: true,
      });
      const sync = hookServerHost().syncServiceRef();
      if (!sync) throw new Error("The approval policy needs a connection.");
      const { prepareTerminalApproval } =
        await import("./execution/approval-launch.js");
      const approval = await prepareTerminalApproval(sync, {
        agent: "claude",
        cwd,
        providerSession: built.resumeId,
        conversationId: hookServerHost().readConversationCache()[sessionId],
        unattended: false,
      });
      const was =
        built.displacedAccount === FLEET_GATE_ACCOUNT
          ? "the fleet account"
          : built.displacedAccount;
      return {
        line: resumeLaunchLine({
          agentType: "claude",
          cwd,
          pane: herdrPaneName(sessionId),
          sessionId,
          resumeAccountPrefix: built.resumeAccountPrefix,
          approvalEnv: approval.approvalEnv,
          resumeCmd: `${built.resumeCmd} ${approval.approvalFlags}`,
        }),
        ...(was
          ? {
              note: `note: runs on your keychain login (was ${was}); it won't follow swarm account switches`,
            }
          : {}),
      };
    },
    launch: async (req, launch) => {
      const release = await accountLifecycleGate.acquireResume("claude");
      try {
        const paneId = await openHerdrTab(req.socketPath, req.workspaceId, {
          ...launch,
          line: hookServerHost().typedLaunchLine(launch.line),
        });
        await new Promise((resolve) =>
          setTimeout(resolve, CLAUDE_SPAWN_CREDENTIAL_GRACE_MS),
        );
        return paneId;
      } finally {
        release();
      }
    },
    closePane: (req, paneId) => closeHerdrPane(req.socketPath, paneId),
    // Up means the SessionStart hook has registered the process as a herdr one: a process found earlier by its
    // argv carries no TERM_PROGRAM, and a cache entry without it sends delivery down the AppleScript route.
    agentUp: (sessionId, waitMs, tick) => {
      sessionProcessCache.delete(sessionId);
      return pollUntilUp(
        async () => {
          const proc = await hookServerHost().findSessionProcess(
            sessionId,
            "claude",
          );
          if (proc?.termProgram === "herdr") {
            void hookServerHost()
              .syncServiceRef()
              ?.registerManagedSession(
                sessionId,
                proc.pid,
                undefined,
                hookServerHost().readConversationCache()[sessionId],
              );
            return true;
          }
          if (proc) sessionProcessCache.delete(sessionId);
          return false;
        },
        waitMs,
        tick,
      );
    },
  };
}

export function startHookServer(): http.Server {
  // Reading the saved port and token is the first thing boot does with the
  // config dir. It is one small file read in another module, which is what
  // keeps it off the loop budget guard's list of forbidden calls here.
  // Same one small file read: the hook routes' secret, and the reading of the
  // installed scripts that decides whether a tokenless hook is still believed.
  const identity = loadHookIdentities(CONFIG_DIR);

  const server = http.createServer((req, res) => {
    if (handleHookIngressHttp(req, res, daemonHookIngressDeps())) return;

    const route = req.url;
    const printAgent =
      route === "/approval/claude-print"
        ? "claude"
        : route === "/approval/codex-print"
          ? "codex"
          : route === "/approval/grok-print"
            ? "grok"
            : undefined;
    if (
      req.method === "POST" &&
      (printAgent ||
        route === "/approval/terminal/register" ||
        route === "/approval/terminal/end" ||
        route === "/approval/sdk-hook")
    ) {
      if (!authorizeLocalRequest(req, terminalServerOptions())) {
        res.writeHead(403).end();
        return;
      }
      const sync = hookServerHost().syncServiceRef();
      if (!sync) {
        res.writeHead(503).end();
        return;
      }
      readHookBody(req, res, 1024 * 1024, (body) => {
        const handle =
          route === "/approval/sdk-hook"
            ? import("./execution/sdk-approval-host.js").then(
                ({ serveSdkApproval }) => serveSdkApproval(body, res),
              )
            : printAgent
              ? import("./execution/approval-print.js").then(
                  ({ serveApprovalPrint }) =>
                    serveApprovalPrint(printAgent, body, sync, res),
                )
              : import("./execution/approval-terminal-daemon.js").then(
                  ({ terminalApprovalRequest }) =>
                    terminalApprovalRequest(
                      route === "/approval/terminal/end"
                        ? route
                        : "/approval/terminal/register",
                      body,
                      sync,
                      res,
                    ),
                );
        void handle.catch(() => {
          if (!res.headersSent) res.writeHead(503);
          res.end();
        });
      });
      return;
    }

    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("ok");
      return;
    }

    if (req.method === "GET" && req.url === "/bench/processes") {
      if (!authorizeLocalRequest(req, terminalServerOptions())) {
        res.writeHead(403).end();
        return;
      }
      const agentPids =
        process.platform === "win32"
          ? null
          : [
              ...new Set(
                [...sessionProcessCache.values()].map((info) => info.pid),
              ),
            ];
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          pid: process.pid,
          rssBytes: process.memoryUsage.rss(),
          agentPids,
        }),
      );
      return;
    }

    // A `swarm vault` read about to hand out a value: take the Vault's current
    // values into redaction first, and answer once they are in.
    if (req.method === "POST" && req.url === VAULT_REFRESH_PATH) {
      req.resume();
      const admitted = admitHookIngress(req);
      if (!admitted.ok)
        return refuseHookIngress(VAULT_REFRESH_PATH, admitted.reason, res);
      void refreshKnownVault().finally(() => {
        res.writeHead(204);
        res.end();
      });
      return;
    }

    // `swarm herd take` from a herdr pane. It kills an agent, so it takes the
    // loopback bearer: the hook token sits in a script every agent runs.
    if (req.method === "POST" && req.url === HERD_TAKE_PATH) {
      if (!hookTokenMatches(hookBearerToken(req.headers), terminalToken())) {
        req.resume();
        return refuseHookIngress(HERD_TAKE_PATH, "bad-token", res);
      }
      readHookBody(req, res, 4096, (body) => {
        void serveHerdTake(body, res, {
          deps: herdTakeDeps,
          validSessionId: (id) => isValidResumeSessionId("claude", id),
          socketPaths: herdrSocketPaths,
          log,
        });
      });
      return;
    }

    if (handleTerminalHttp(req, res, terminalServerOptions())) return;
    if (handleVaultHttp(req, res, vaultServerOptions())) return;
    if (handleBrowserFocusHttp(req, res, terminalServerOptions())) return;
    if (handleNotificationHttp(req, res, terminalServerOptions())) return;
    if (handleFsBrowseHttp(req, res, terminalServerOptions())) return;
    if (handleMemoryHttp(req, res, terminalServerOptions())) return;
    if (handleEvalsHttp(req, res, terminalServerOptions())) return;

    res.writeHead(404);
    res.end();
  });

  terminalServerHandle = attachTerminalServer(server, terminalServerOptions());
  vaultServerHandle = attachVaultServer(server, vaultServerOptions());
  // Browser watch rides the same server, token and origin rules — a viewer
  // that can reach the terminal can watch the managed browser's tabs.
  watchServerHandle = attachWatchServer(server, terminalServerOptions());
  startVaultMirror();

  startTerminalMaintenance(hookServerHost().tmuxExec, log);
  // Bounce unprovoked raises by agent-driven Chromes (see focusSentinel.ts).
  void startFocusSentinel(log).then((t) => t?.unref?.());

  // The identity file is not unlinked on stop: the next boot reads it back to
  // keep the port and token. Readers tell a stale file apart through the port
  // in hook-port and the pid.
  //
  // A daemon with no loopback surface is a serious state, so the failure paths
  // go to logWarn, which is uploaded, rather than to log. The catch is the last
  // net: an unhandled rejection aborts the process under node, which is how the
  // npm build runs the daemon.
  listenOnSavedPort(server, {
    configDir: CONFIG_DIR,
    identity,
    log,
    warn: (m) => logWarn(m),
  })
    .then((port) => {
      setHookServerPort(port);
      resolveHookListening(port);
    })
    .catch((err) =>
      logWarn(
        `Hook server listen threw: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );

  // listenOnSavedPort owns errors up to the listen; this catches the rest.
  server.on("error", (err) => {
    if (hookServerPort > 0) log(`Hook server error: ${err.message}`);
  });

  return server;
}

export function stopHookServer(): void {
  if (vaultMirror) {
    vaultMirror.stop();
    vaultMirror = null;
  }
  if (terminalServerHandle) {
    terminalServerHandle.close();
    terminalServerHandle = null;
  }
  if (vaultServerHandle) {
    vaultServerHandle.close();
    vaultServerHandle = null;
  }
  if (watchServerHandle) {
    watchServerHandle.close();
    watchServerHandle = null;
  }
  const hookServer = hookServerHost().hookServer();
  if (hookServer) {
    hookServer.close();
    hookServerHost().setHookServer(null);
  }
  try {
    fs.unlinkSync(hookPortFile(CONFIG_DIR));
  } catch {}
}

// Find the tool_use the session is genuinely *blocked* on (has no matching
// tool_result yet). Returns null when the newest tool_use already completed —
// that tool is not pending, so reporting it would spawn a phantom Approve/Deny
// footer. This matters because Claude Code buffers the AskUserQuestion tool_use
// and doesn't flush it to the transcript until it's answered: while the session
// waits on a question, the newest tool_use physically present in the JSONL is
// the previous (already-resolved) Read/Bash. Without the completed-id guard that
// finished tool gets mis-reported as a pending permission.
export function extractPendingToolUseFromTail(
  tailContent: string,
): { tool_name: string; arguments_preview: string } | null {
  const lines = tailContent.trim().split("\n");
  const tail = lines.slice(-20);

  let lastToolUse: { name: string; input: any; id?: string } | null = null;
  const completedToolIds = new Set<string>();

  for (const line of tail) {
    try {
      const entry = JSON.parse(line);
      const msg = entry.message || entry;
      const blocks = Array.isArray(msg.content) ? msg.content : [];
      for (const block of blocks) {
        if (block.type === "tool_result")
          completedToolIds.add(block.tool_use_id);
        if (block.type === "tool_use")
          lastToolUse = { name: block.name, input: block.input, id: block.id };
      }
    } catch {}
  }

  if (!lastToolUse) return null;
  if (lastToolUse.id && completedToolIds.has(lastToolUse.id)) return null;

  let preview = "";
  if (lastToolUse.input) {
    if (typeof lastToolUse.input.command === "string") {
      preview = lastToolUse.input.command;
    } else if (typeof lastToolUse.input.file_path === "string") {
      preview = lastToolUse.input.file_path;
    } else if (typeof lastToolUse.input.pattern === "string") {
      preview = lastToolUse.input.pattern;
    } else {
      preview = JSON.stringify(lastToolUse.input).slice(0, 300);
    }
  }
  if (lastToolUse.input?.description) {
    preview = `${lastToolUse.input.description}\n${preview}`;
  }

  return {
    tool_name: lastToolUse.name,
    arguments_preview: preview.slice(0, 500),
  };
}

// Off the loop: runs on every permission prompt the hook reports. A missing
// file lands in the read's own catch.
export async function extractPendingToolUseFromTranscriptAsync(
  transcriptPath: string,
): Promise<{ tool_name: string; arguments_preview: string } | null> {
  if (!transcriptPath) return null;
  try {
    return extractPendingToolUseFromTail(
      await readFileTailAsync(transcriptPath, 32768),
    );
  } catch {
    return null;
  }
}

import { loadOrCreateHookToken } from "./hookIdentity.js";
import {
  type HookStatusData,
  lastHookStatus,
} from "./transcript-pass-state.js";
import { resumeFatalReasons } from "./resume-state.js";
import { repairAttempts } from "./session-repair.js";
import type { PermissionMode } from "./daemon-commands/dependencies.js";
import * as fs from "fs";
import * as path from "path";
import * as http from "http";
import { ingestStatusLineUsage } from "./ccAccounts.js";
import { STATUSLINE_HOOK_PATH } from "./statuslineHook.js";
import { shortId } from "./sessionProcessMatcher.js";
import { handStartedAt, launchTokenLedger } from "./launchToken.js";
import {
  loadOrCreateIdentity,
  type LoopbackIdentity,
} from "./loopbackIdentity.js";
import {
  admitHookRequest,
  createLegacyHookGrace,
  type HookAdmission,
} from "./hookAdmission.js";
import { HookStatusGate } from "./hookStatusGate.js";
import {
  appendStatusSpool,
  isSpoolableStatus,
  isSafeStatusSessionId,
} from "./statusSpool.js";
import type { AgentStatus } from "@codecast/sessions/agentStatus";
import { defaultConfigDir } from "./config/configDir.js";
import { log } from "./daemon-log.js";
import { hookServerHost } from "./hook-server-host.js";
import { lastSentAgentStatus } from "./turn-markers.js";

const CONFIG_DIR = defaultConfigDir();

// The wire form of the record above. The hook builds ONE dict of extras,
// urlencodes it for the push and writes the same dict to the fallback file, so
// both transports deliver the extras as strings. Coercing them in one place
// keeps every reader (the HTTP handler, the watcher, the boot replay) honest.
export type HookStatusWire = Omit<
  HookStatusData,
  "session_boundary" | "turn_completed_at" | "dialog"
> & {
  session_boundary?: boolean | string;
  dialog?: boolean | string;
  turn_completed_at?: number | string;
};

export function normalizeHookStatus(raw: HookStatusWire): HookStatusData {
  const stamp =
    typeof raw.turn_completed_at === "string"
      ? parseInt(raw.turn_completed_at, 10)
      : raw.turn_completed_at;
  return {
    ...raw,
    session_boundary:
      raw.session_boundary === true ||
      raw.session_boundary === "1" ||
      raw.session_boundary === "true"
        ? true
        : undefined,
    dialog:
      raw.dialog === true || raw.dialog === "1" || raw.dialog === "true"
        ? true
        : undefined,
    turn_completed_at:
      typeof stamp === "number" && Number.isFinite(stamp) && stamp > 0
        ? stamp
        : undefined,
  };
}

export type AppServerThreadStatus = { type?: string; activeFlags?: string[] };

/** The status codecast last published for a session, else the last one a hook
 *  reported. */
export function currentAgentStatus(sessionId: string): AgentStatus | undefined {
  return (
    lastSentAgentStatus.get(sessionId) ?? lastHookStatus.get(sessionId)?.status
  );
}

// Last synthetic-prompt uuid emitted per session. The heartbeat clears the pending
// guard whenever the pane momentarily stops showing a menu, so a resumed session that
// re-renders the same blocking menu would otherwise re-emit (and re-surface, since the
// card carries timestamp:now) the identical prompt over and over. Suppress that here;
// it's cleared on answer delivery so a genuine re-ask of the same question re-emits.
export const lastEmittedSyntheticPrompt = new Map<string, string>();

// Synthetic prompts we have CLOSED (synced a tool_result for), keyed by the base
// content-deterministic uuid, valued by how many times. A TUI menu (a /model
// confirmation, a trust dialog) has no JSONL counterpart, so nothing ever writes
// a tool_result for its scraped card — without an explicit close the card stays
// an open, answerable AskUserQuestion in the conversation forever, and clicking
// it fires keys into whatever the pane shows NOW (this is how a stale /model
// card opened a Shell-details overlay and wedged delivery, 2026-08-21). The
// count also disambiguates a re-emit: the same menu re-detected after a close
// must mint a fresh uuid, or the new card would be born answered by the old
// tool_result.
export const closedSyntheticPrompts = new Map<string, number>();

// Exported for tests (daemon.synthetic-prompt-close.test.ts) — the closure
// lifecycle is otherwise only reachable through live tmux scrapes.
export const syntheticPromptTestSeam = {
  lastEmittedSyntheticPrompt,
  closedSyntheticPrompts,
};

export const AGENT_STATUS_DIR = path.join(CONFIG_DIR, "agent-status");

// The last status the hook wrote for a session, read from its file. Unlike
// lastSentAgentStatus it survives a daemon restart.
export function agentStatusOnDisk(
  sessionId: string,
  dir = AGENT_STATUS_DIR,
): AgentStatus | undefined {
  if (!isSafeStatusSessionId(sessionId)) return undefined;
  try {
    const status = JSON.parse(
      fs.readFileSync(path.join(dir, `${sessionId}.json`), "utf8"),
    )?.status;
    return typeof status === "string" ? (status as AgentStatus) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The session's last known status: what this daemon last sent, else what the
 * hook last wrote. The in-memory map is empty after every restart until the
 * session speaks again, and an idle session says nothing; the file survives.
 */
export function knownAgentStatus(sessionId: string): AgentStatus | undefined {
  return lastSentAgentStatus.get(sessionId) ?? agentStatusOnDisk(sessionId);
}

// Every write of an agent status file rides this one chain. Two statuses for a
// session (a PostToolUse then a Stop) must land in that order, and two writes
// racing on one path can also leave bytes the boot replay cannot parse. One
// chain for all writers rather than one each, because the boot window ends mid
// flight: a status deferred by the gate below and one persisted by the handler
// can be in the air for the same session at the same moment.
//
// `payload` is a thunk so the record written is the one that is current when
// the write runs, not the one that was current when it was queued.
let agentStatusWriteChain: Promise<void> = Promise.resolve();

export function queueAgentStatusWrite(
  sessionId: string,
  payload: () => HookStatusData,
): void {
  agentStatusWriteChain = agentStatusWriteChain
    .then(() => fs.promises.mkdir(AGENT_STATUS_DIR, { recursive: true }))
    .then(() =>
      fs.promises.writeFile(
        path.join(AGENT_STATUS_DIR, `${sessionId}.json`),
        JSON.stringify(payload()),
      ),
    )
    .catch(() => {});
}

// The deferral's second write: one line on the session's spool, so a burst
// during the boot window replays in the order it happened instead of
// collapsing to whatever the file above holds last (ct-49531). Rides the same
// chain as that write, which is what keeps the two files agreeing on order.
function queueAgentStatusSpoolAppend(
  sessionId: string,
  data: HookStatusData,
): void {
  if (!isSpoolableStatus(data.status)) return;
  agentStatusWriteChain = agentStatusWriteChain
    .then(() => appendStatusSpool(AGENT_STATUS_DIR, sessionId, data))
    .catch(() => {});
}

// The loopback server listens seconds into boot; the /hook/status handler
// exists only once the caches it closes over do. Until then a status lands in
// the agent-status directory, where the chokidar watcher and the boot replay
// below already drain it. See hookStatusGate.ts for why the daemon writes those
// files rather than letting the hook script fall back on its own.
export const hookStatusGate = new HookStatusGate<HookStatusData>(
  (sessionId, data) => {
    queueAgentStatusWrite(sessionId, () => data);
    queueAgentStatusSpoolAppend(sessionId, data);
  },
);

export function setHookStatusSink(
  sink: (sessionId: string, data: HookStatusData) => void,
): void {
  hookStatusGate.setSink(sink);
}

// Is this hook post from the process that owns its pane? The ledger holds the
// current launch token per pane and retires a pane on kill, close and relocate;
// an orphan left behind by a kill or a resume carries a superseded token and is
// dropped here rather than reported as the session's status (ct-49532). A post
// with no token is a hook script from before this shipped — accepted for one
// release, logged once per pane.
export function admitHookPost(
  sessionId: string,
  data: HookStatusData,
): boolean {
  // "thinking" is UserPromptSubmit and nothing else, so it is the turn start a
  // retired pane can come back on.
  // legacyScripts: a tokenless post is explicable only while a hook script too
  // old to forward the pane's launch token is still installed here. The same
  // reading that decides whether a tokenless HTTP post is believed decides
  // this, so the two migrations end together (hookAdmission.ts).
  // handStartedAt: a session resumed by hand outside codecast (herdr, Ghostty)
  // has no token to forward either. Its SessionStart claim, written with an
  // empty launch token, tells it apart from an old script. Read only for a
  // tokenless post; the read is memoized (registryRegistrationFor).
  const verdict = launchTokenLedger().admit({
    sessionId,
    token: data.launch_token,
    newTurn: data.status === "thinking",
    legacyScripts: legacyHookGrace?.allowed() ?? true,
    ...(data.launch_token
      ? {}
      : {
          handStartedAt: handStartedAt(
            hookServerHost().registryRegistrationFor(sessionId),
          ),
        }),
  });
  if (verdict.notable) {
    log(
      `[IDENTITY] hook post ${verdict.decision === "drop" ? "dropped" : "accepted"} for session ${shortId(sessionId)} status=${data.status} (${verdict.reason})`,
    );
  }
  return verdict.decision === "accept";
}

// Where codecast-status.sh drops a pending AskUserQuestion's full tool_input, keyed by
// session id. The buffered turn isn't in the JSONL yet, so this sidecar is the only
// full-fidelity source for the question while it waits to be answered.
export const ASK_INPUT_DIR = path.join(CONFIG_DIR, "ask-input");

export const skillsSyncedConversations = new Set<string>();

export async function clearConversationResumeState(
  conversationId: string | undefined,
  sessionId: string | undefined,
): Promise<void> {
  if (sessionId) {
    resumeFatalReasons.delete(sessionId);
    repairAttempts.delete(sessionId);
  }
  if (!conversationId) return;
  hookServerHost().conversationResumeFailures().delete(conversationId);
  repairAttempts.delete(conversationId);
}

export function mapCodexAppServerThreadStatusToAgentStatus(
  status: AppServerThreadStatus | null | undefined,
): AgentStatus | null {
  if (!status?.type) return null;
  switch (status.type) {
    case "idle":
      return "idle";
    case "active":
      return status.activeFlags?.includes("waitingOnApproval") ||
        status.activeFlags?.includes("waitingOnUserInput")
        ? "permission_blocked"
        : "working";
    case "systemError":
      return "stopped";
    default:
      return null;
  }
}

export let hookServerPort = 0;

// Secret for the integrated terminal. The web fetches it through the
// authenticated get_terminal_endpoint daemon command, then presents it on the
// loopback WebSocket. An unauthenticated socket that spawns shells would be
// remote code execution for any page the user visits. The daemon keeps this
// token on disk (loopbackIdentity.ts) so a restart does not invalidate an open
// panel; `cast daemon rotate-token` replaces it. Being on disk makes it state
// rather than a module constant: read it through terminalToken().
export let loopbackIdentity: LoopbackIdentity | null = null;

// Empty until the identity loads at the top of startHookServer. Nothing can
// authenticate against an empty value: terminalServer.ts refuses an empty
// configured token outright, because a constant-time compare of two
// zero-length buffers reports a match.
export function terminalToken(): string {
  return loopbackIdentity?.token ?? "";
}

// The hook routes carry their own secret, separate from the loopback bearer
// above: a hook needs to report status, never to spawn a shell or write the
// vault, and its token sits in a script every agent on the machine executes.
// Loaded at the top of startHookServer. See hookIdentity.ts for the file and
// hookAdmission.ts for how a script installed before this shipped is upgraded.
export let hookToken = "";

export let legacyHookGrace: { allowed(): boolean } | null = null;

export function loadHookIdentities(configDir: string): LoopbackIdentity {
  const identity = loadOrCreateIdentity(configDir);
  loopbackIdentity = identity;
  hookToken = loadOrCreateHookToken(configDir);
  legacyHookGrace = createLegacyHookGrace({
    home: process.env.HOME || "",
    log,
  });
  return identity;
}

export function setHookServerPort(port: number): void {
  hookServerPort = port;
}

const hookRefusalsLogged = new Map<string, number>();

const HOOK_REFUSAL_LOG_EVERY_MS = 10 * 60 * 1000;

/** Admission for one request on a hook route. The routes call this before they
 *  read a single parameter, so a refused request cannot reach any effect. */
export function admitHookIngress(req: http.IncomingMessage): HookAdmission {
  return admitHookRequest(req.headers, {
    token: hookToken,
    legacyAllowed: () => legacyHookGrace?.allowed() ?? false,
  });
}

/** Refuse a hook request: 401, no body worth parsing, nothing written. Logged
 *  at most once per reason per ten minutes, because a process posting without
 *  the token will keep posting. */
export function refuseHookIngress(
  route: string,
  reason: string,
  res: http.ServerResponse,
): void {
  const key = `${route}:${reason}`;
  const now = Date.now();
  if (now - (hookRefusalsLogged.get(key) ?? 0) >= HOOK_REFUSAL_LOG_EVERY_MS) {
    hookRefusalsLogged.set(key, now);
    log(`[HOOK] refused ${route} (${reason})`);
  }
  res.writeHead(401, { "Content-Type": "text/plain" });
  res.end("unauthorized");
}

// --- Live usage from a session's statusLine command ---
// Claude Code hands every turn's rate-limit windows to the statusLine command,
// and codecast-statusline.sh posts them here (see statuslineHook.ts). That is a
// reading per turn where the OAuth usage endpoint gives one per five minutes,
// so it is what auto-switch gets to see when an account is burning down fast.
//
// Unauthenticated, like /hook/status beside it: both are loopback-only, and a
// local process could already forge a status event. What it writes is a
// percentage, never a token. A forged post can at worst make auto-switch move
// sessions to another saved account — visible, reversible, and it costs the
// forger nothing to instead post the same thing as a real session.
const STATUSLINE_MAX_BODY = 64 * 1024;

const STATUSLINE_LOG_EVERY_MS = 10 * 60 * 1000;

const statusLineLogged = new Map<string, number>();

/** A hook post's body, or a 413 and nothing when it runs past `max`. */
export function readHookBody(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  max: number,
  onBody: (body: string) => void,
): void {
  const chunks: Buffer[] = [];
  let size = 0;
  let aborted = false;
  req.on("data", (chunk: Buffer) => {
    if (aborted) return;
    size += chunk.length;
    if (size > max) {
      aborted = true;
      res.writeHead(413);
      res.end();
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on("end", () => {
    if (!aborted) onBody(Buffer.concat(chunks).toString("utf-8"));
  });
}

export function handleStatusLinePost(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): void {
  readHookBody(req, res, STATUSLINE_MAX_BODY, (body) => {
    // The hook fires and forgets, so nothing here retries and nothing may
    // throw out of the request: a bad payload is dropped, not reported.
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("ok");
    void (async () => {
      try {
        const account =
          new URL(req.url ?? "/", "http://localhost").searchParams.get(
            "account",
          ) || undefined;
        const result = await ingestStatusLineUsage(JSON.parse(body), {
          account,
        });
        if (!result?.wrote) return;
        const last = statusLineLogged.get(result.key) ?? 0;
        const now = Date.now();
        if (now - last < STATUSLINE_LOG_EVERY_MS) return;
        statusLineLogged.set(result.key, now);
        const pct = (w?: { percent: number }) => (w ? `${w.percent}%` : "—");
        log(
          `[CC-USAGE] live ${account ?? "active"} (${result.key.slice(0, 8)}) session=${pct(result.snapshot.session)} weekly=${pct(result.snapshot.weekly)}`,
        );
      } catch {}
    })();
  });
}

/**
 * The two hook ingress routes, as one testable unit.
 *
 * Both are written to by a script on the user's disk rather than by the web,
 * and both used to take anything that reached loopback. They are extracted
 * here so a regression can drive the REAL route with inert delivery: a test
 * that re-implements the admission rules would prove nothing about them.
 *
 * Returns true when the request was handled — the same contract as
 * handleTerminalHttp beside it.
 */
export interface HookIngressDeps {
  admit: (req: http.IncomingMessage) => HookAdmission;
  refuse: (route: string, reason: string, res: http.ServerResponse) => void;
  deliver: (
    sessionId: string,
    data: HookStatusData,
  ) => "delivered" | "deferred";
  statusLine: (req: http.IncomingMessage, res: http.ServerResponse) => void;
}

export function handleHookIngressHttp(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  deps: HookIngressDeps,
): boolean {
  // Live account usage forwarded by a session's statusLine command
  // (statuslineHook.ts). Ahead of /hook/status because their paths share a
  // prefix; the method keeps them apart, and this makes that explicit.
  if (req.method === "POST" && req.url?.startsWith(STATUSLINE_HOOK_PATH)) {
    const admitted = deps.admit(req);
    if (!admitted.ok) {
      // Drain rather than read: a refused post must not have its body parsed,
      // and an unread request would hold the socket open.
      req.resume();
      deps.refuse(STATUSLINE_HOOK_PATH, admitted.reason, res);
      return true;
    }
    deps.statusLine(req, res);
    return true;
  }

  if (req.method === "GET" && req.url?.startsWith("/hook/status")) {
    // Before anything is parsed: an unauthenticated caller must not be able to
    // name a session, a status or a transcript path at all.
    const admitted = deps.admit(req);
    if (!admitted.ok) {
      deps.refuse("/hook/status", admitted.reason, res);
      return true;
    }

    const url = new URL(req.url, `http://localhost`);
    const sessionId = url.searchParams.get("session_id");
    const status = url.searchParams.get("status") as AgentStatus | null;
    const ts = url.searchParams.get("ts");
    const permissionMode = url.searchParams.get("permission_mode") as
      | PermissionMode
      | undefined;
    const message = url.searchParams.get("message") || undefined;
    const transcriptPath = url.searchParams.get("transcript_path") || undefined;
    const launchToken = url.searchParams.get("launch_token") || undefined;
    const sessionBoundary =
      url.searchParams.get("session_boundary") || undefined;
    const turnCompletedAt =
      url.searchParams.get("turn_completed_at") || undefined;
    const dialog = url.searchParams.get("dialog") || undefined;

    if (!sessionId || !status || !ts) {
      res.writeHead(400);
      res.end("missing params");
      return true;
    }

    // Both status paths below build a file path out of this id.
    // `session_id=../config` would write over ~/.codecast/config.json. Session
    // ids are uuids, so anything that is not a plain id is a caller trying
    // something. Checking here covers the gate's deferred write and
    // persistHookStatus alike.
    if (!isSafeStatusSessionId(sessionId)) {
      res.writeHead(400);
      res.end("bad session_id");
      return true;
    }

    const data: HookStatusData = normalizeHookStatus({
      status,
      ts: parseInt(ts, 10),
      ...(permissionMode && { permission_mode: permissionMode }),
      ...(message && { message }),
      ...(transcriptPath && { transcript_path: transcriptPath }),
      ...(launchToken && { launch_token: launchToken }),
      ...(sessionBoundary && { session_boundary: sessionBoundary }),
      ...(turnCompletedAt && { turn_completed_at: turnCompletedAt }),
      ...(dialog && { dialog }),
    });

    if (deps.deliver(sessionId, data) === "delivered") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("ok");
    } else {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end('{"status":"warming"}');
    }
    return true;
  }

  return false;
}

/** The deps the daemon itself runs those routes with. */
export function daemonHookIngressDeps(): HookIngressDeps {
  return {
    admit: admitHookIngress,
    refuse: refuseHookIngress,
    deliver: (sessionId, data) => hookStatusGate.deliver(sessionId, data),
    statusLine: handleStatusLinePost,
  };
}

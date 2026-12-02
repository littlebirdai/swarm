import * as fs from "fs";
import * as path from "path";
import type { ConversationCache } from "./daemon-commands/dependencies.js";
import { hasTmux } from "./tmux.js";
import { sessionServerSockets } from "./tmuxRoute.js";
import type { SyncService } from "./syncService.js";
import { extractTeamInfo, type ParsedMessage } from "./parser.js";
import { log } from "./daemon-log.js";
import {
  parseLsofPidPaths,
  parsePidPpidMap,
  collectAncestorPids,
  resolveSpawnerSessionId,
} from "./sessionProcessMatcher.js";
import { agentSessionFromTranscriptPath } from "./transcriptDirWatcher.js";
import { readFileHeadLines } from "./transcript-file-head.js";
import { sessionProcessCache } from "./transcript-pass-state.js";
import { findSessionFile } from "./session-file-index.js";
import { execFileAsync as _execFileAsync } from "./proc.js";
import { inheritedConversationOfHeadless } from "./headlessRuns.js";
import type { AgentClientId } from "@codecast/agent-clients/agentClients";
import { TmuxSpawnRegistry } from "./tmuxSpawns.js";
import { declaredSpawnParent } from "./spawnParents.js";
import { defaultConfigDir } from "./config/configDir.js";
import { passHost } from "./transcript-pass-host.js";

const CONFIG_DIR = defaultConfigDir();

// ── Agent-team "spawned by" linking ──────────────────────────────────────────
// A teammate session's JSONL lines carry teamName/agentName stamps. Resolve the
// team's LEAD to a conversation and link the teammate to it via
// conversations.linkSpawnedBy (spawned_by_conversation_id). The inbox nests a
// teammate under its lead through that pointer (nestParentIdOf); it never sets
// parent_conversation_id, so the teammate keeps first-class semantics.
//
// Resolving the lead is the hard part: ~/.claude/teams/<team>/config.json
// records leadSessionId, but team creation re-mints the lead's session id, so
// that id almost never matches a synced session. Fast path: the config id
// resolves in the conversation cache. Fallback (works while the team is live):
// the worker's tmux pane and the lead's pane share one tmux session — walk the
// non-member panes' process trees to a pid with a ~/.claude/sessions/<pid>.json
// entry, which names that agent's CURRENT session id.
export const teamLinkDone = new Set<string>();

const teamLinkAttempts = new Map<string, number>();

const TEAM_LINK_MAX_ATTEMPTS = 3;

async function resolveTeamLeadConversation(
  teamName: string,
  agentName: string,
  conversationCache: ConversationCache,
): Promise<string | null> {
  let cfg: any;
  try {
    cfg = JSON.parse(
      fs.readFileSync(
        path.join(
          process.env.HOME || "",
          ".claude",
          "teams",
          teamName,
          "config.json",
        ),
        "utf-8",
      ),
    );
  } catch {
    return null;
  }

  const leadSessionId: string | undefined = cfg?.leadSessionId;
  if (leadSessionId && conversationCache[leadSessionId]) {
    return conversationCache[leadSessionId];
  }

  const members: any[] = Array.isArray(cfg?.members) ? cfg.members : [];
  const me = members.find((m) => m?.name === agentName);
  const memberPanes = new Set<string>(
    members
      .map((m) => m?.tmuxPaneId)
      .filter((p: any) => typeof p === "string" && p.startsWith("%")),
  );
  const myPane: string | undefined = me?.tmuxPaneId;
  if (!myPane || !myPane.startsWith("%") || !hasTmux()) return null;
  // A pane id names a pane only within one tmux server; with agent sessions on
  // servers of their own the same id exists on many, so it identifies no lead.
  if (sessionServerSockets().length > 0) return null;

  try {
    const { stdout: sessOut } = await passHost().tmuxExec([
      "display-message",
      "-p",
      "-t",
      myPane,
      "#{session_name}",
    ]);
    const tmuxSession = sessOut.trim();
    if (!tmuxSession) return null;
    const { stdout: panesOut } = await passHost().tmuxExec([
      "list-panes",
      "-s",
      "-t",
      tmuxSession,
      "-F",
      "#{pane_id} #{pane_pid}",
    ]);
    const rootPids: number[] = [];
    for (const line of panesOut.trim().split("\n")) {
      const [paneId, pidStr] = line.trim().split(/\s+/);
      if (!paneId || memberPanes.has(paneId)) continue; // teammates' own panes can't be the lead
      const pid = parseInt(pidStr, 10);
      if (!isNaN(pid)) rootPids.push(pid);
    }
    if (rootPids.length === 0) return null;

    // One process snapshot → children map → BFS from the candidate panes' root
    // pids. Any descendant with a ~/.claude/sessions/<pid>.json entry is a live
    // agent whose registry names its current session id.
    const psOut = (
      await passHost().psSnapshotLines(["-axo", "pid=,ppid="])
    ).join("\n");
    const children = new Map<number, number[]>();
    for (const line of psOut.trim().split("\n")) {
      const [pidStr, ppidStr] = line.trim().split(/\s+/);
      const pid = parseInt(pidStr, 10);
      const ppid = parseInt(ppidStr, 10);
      if (isNaN(pid) || isNaN(ppid)) continue;
      if (!children.has(ppid)) children.set(ppid, []);
      children.get(ppid)!.push(pid);
    }
    const queue = [...rootPids];
    const seen = new Set<number>(queue);
    const leadConvIds = new Set<string>();
    while (queue.length > 0) {
      const pid = queue.shift()!;
      for (const child of children.get(pid) ?? []) {
        if (!seen.has(child)) {
          seen.add(child);
          queue.push(child);
        }
      }
      const sid = readPidRegistrySessionId(pid);
      if (sid && conversationCache[sid])
        leadConvIds.add(conversationCache[sid]);
    }
    // Exactly one live non-member agent in this tmux session — that's the lead.
    // Zero or several means we can't tell; stay unlinked rather than guess.
    if (leadConvIds.size === 1)
      return leadConvIds.values().next().value ?? null;
    return null;
  } catch {
    return null;
  }
}

export async function maybeLinkTeamSpawn(
  sessionId: string,
  conversationId: string,
  content: string,
  syncService: SyncService,
  conversationCache: ConversationCache,
): Promise<void> {
  const info = extractTeamInfo(content);
  if (!info) return;
  const attempts = (teamLinkAttempts.get(sessionId) ?? 0) + 1;
  teamLinkAttempts.set(sessionId, attempts);
  if (attempts > TEAM_LINK_MAX_ATTEMPTS) {
    teamLinkDone.add(sessionId);
    return;
  }
  const parentConvId = await resolveTeamLeadConversation(
    info.teamName,
    info.agentName,
    conversationCache,
  );
  if (!parentConvId || parentConvId === conversationId) {
    if (attempts >= TEAM_LINK_MAX_ATTEMPTS) {
      teamLinkDone.add(sessionId);
      log(
        `Could not resolve lead for teammate ${info.agentName} (${sessionId.slice(0, 8)}, team ${info.teamName}) — leaving unlinked`,
      );
    }
    return;
  }
  await syncService.linkSpawnedBy(
    parentConvId,
    conversationId,
    info.teamName,
    info.agentName,
  );
  teamLinkDone.add(sessionId);
  log(
    `Linked teammate ${info.agentName} (${sessionId.slice(0, 8)}) -> lead conversation ${parentConvId.slice(0, 12)} (team ${info.teamName})`,
  );
}

// ── Spawned-agent parent linking (process ancestry) ─────────────────────────
// A headless agent launched by another session's Bash tool (`codex exec ...`,
// `claude -p ...`) writes a brand-new top-level transcript that neither the
// subagents/ path check nor tmux-spawn tracking can attribute — so it used to
// surface as a loose first-class inbox card. While the child runs, though, its
// ppid chain leads to the spawning agent's pid, which Claude Code registers in
// ~/.claude/sessions/<pid>.json with its CURRENT session id. Resolve that to a
// conversation and stamp the child as its subagent. Sessions that fail to
// resolve at creation get a few bounded retries on later sync passes (the
// child process may not have been visible yet), then stay first-class.
export const spawnLinkAttempts = new Map<string, number>();

const SPAWN_LINK_MAX_ATTEMPTS = 3;

// Children whose client-native parent pointer (codex review wrapper session,
// opencode task-tool parent_id) named a session with no conversation yet —
// linked retroactively when the parent's conversation syncs.
export const pendingNativeParents = new Map<
  string,
  { parentSessionId: string; description?: string }
>();

const retiringCodexReviews = new Set<string>();

function pidRegistryDir(): string {
  return path.join(process.env.HOME || "", ".claude", "sessions");
}

function readPidRegistrySessionId(pid: number): string | null {
  try {
    const regPath = path.join(pidRegistryDir(), `${pid}.json`);
    if (!fs.existsSync(regPath)) return null;
    const reg = JSON.parse(fs.readFileSync(regPath, "utf-8"));
    return typeof reg?.sessionId === "string" ? reg.sessionId : null;
  } catch {
    return null;
  }
}

// A headless claude (`claude -p`, which is what `cast exec` runs) has no tty
// and appends to its transcript without holding it open, so neither lsof nor
// findSessionProcess finds it. It still registers its own pid.
function pidsRegisteredForSession(sessionId: string): number[] {
  try {
    return fs
      .readdirSync(pidRegistryDir())
      .map((name) => /^(\d+)\.json$/.exec(name)?.[1])
      .filter((pid): pid is string => !!pid)
      .map(Number)
      .filter((pid) => readPidRegistrySessionId(pid) === sessionId);
  } catch {
    return [];
  }
}

// lsof-by-file finds the transcript's writer even when it has no tty, which is
// exactly the headless case findSessionProcess skips by design.
export async function pidsWithFileOpen(filePath: string): Promise<number[]> {
  try {
    const { stdout } = await passHost().execAsync(
      `lsof -t -- ${JSON.stringify(filePath)} 2>/dev/null`,
    );
    return stdout
      .trim()
      .split("\n")
      .map((s) => parseInt(s.trim(), 10))
      .filter((n) => !isNaN(n) && n !== process.pid);
  } catch {
    return []; // lsof exits non-zero when nothing has the file open
  }
}

// Identify ancestors that write no pid registry (every client except claude) by
// the transcript each one holds open — one lsof covers the whole chain, and the
// first agent-owned path a process has open names its session.
async function ancestorTranscriptSessionIds(
  pids: number[],
): Promise<Map<number, string>> {
  const byPid = new Map<number, string>();
  if (pids.length === 0) return byPid;
  try {
    const { stdout } = await passHost().execAsync(
      `lsof -p ${pids.join(",")} -F pn 2>/dev/null`,
    );
    for (const [pid, paths] of parseLsofPidPaths(stdout)) {
      for (const openPath of paths) {
        const ref = agentSessionFromTranscriptPath(openPath);
        if (ref) {
          byPid.set(pid, ref.sessionId);
          break;
        }
      }
    }
  } catch {
    // lsof exits non-zero when a pid died mid-walk; the chain just goes unresolved
  }
  return byPid;
}

/** The first top-level `timestamp` in a transcript. Claude Code opens with
 *  untimed metadata lines and can put a SessionStart hook attachment of tens
 *  of kilobytes before the first timed record, so this parses whole lines
 *  rather than matching a fixed prefix (which also sees timestamps quoted
 *  inside content). */
export function transcriptStartedAt(filePath: string): number {
  for (const line of readFileHeadLines(filePath, 16).split("\n")) {
    if (!line.trim()) continue;
    try {
      const timestamp = (JSON.parse(line) as { timestamp?: unknown }).timestamp;
      if (typeof timestamp === "string") return Date.parse(timestamp);
    } catch {
      // A torn last line: keep looking at the ones before it.
    }
  }
  return NaN;
}

export async function trackTmuxSpawns(
  messages: ParsedMessage[],
  parent: string,
  syncService: SyncService,
  conversationCache: ConversationCache,
): Promise<void> {
  const names = new Set(tmuxSpawnRegistry.record(messages, parent));
  if (!names.size) return;
  for (const [childSid, info] of sessionProcessCache) {
    const name = info.tmuxTarget?.split(":")[0];
    const child = conversationCache[childSid];
    if (!name || !names.has(name) || !child || child === parent) continue;
    const transcript = findSessionFile(childSid);
    if (
      !transcript ||
      tmuxSpawnRegistry.parent(name, transcriptStartedAt(transcript.path)) !==
        parent
    )
      continue;
    await syncService.linkSessions(parent, child);
    spawnLinkAttempts.delete(childSid);
    log(
      `Linked tmux-spawned child ${childSid.slice(0, 8)} -> parent ${parent.slice(0, 12)}`,
    );
  }
}

// Process evidence dies with the child: a `codex exec` that fails fast (usage
// limit, bad flag) exits during the passes before its first message lands, and
// the conversation is created on a later pass. So the walk remembers every
// spawner it names, keyed by the child session, and any later pass maps those
// names to a conversation after the process is gone.
type SpawnerCandidate =
  | { conversationId: string }
  | { sessionId: string }
  | { inheritedConversationId: string };

// The conversation a headless run's process inherited from the session whose
// Bash started it. This is the one route that names the spawner of a detached
// run (`nohup codex exec … &`): its parent process is init, so the ancestor
// walk below ends at once, and codex has no session hook to declare a parent.
async function inheritedConversationOfPid(pid: number): Promise<string | null> {
  try {
    const { stdout } = await _execFileAsync(
      "ps",
      ["eww", "-o", "command=", "-p", String(pid)],
      {
        timeout: 5_000,
        killSignal: "SIGKILL",
        maxBuffer: 16 * 1024 * 1024,
        env: passHost().SAFE_ENV,
      },
    );
    return inheritedConversationOfHeadless(String(stdout).trim());
  } catch {
    return null; // the process exited between the lookup and the read
  }
}

const spawnerCandidates = new Map<string, SpawnerCandidate[]>();

async function walkSpawnerCandidates(
  filePath: string,
  sessionId: string,
  agentType: AgentClientId,
  spawnRegistry: TmuxSpawnRegistry,
): Promise<SpawnerCandidate[]> {
  let pids = await pidsWithFileOpen(filePath);
  if (pids.length === 0) {
    const proc = await passHost().findSessionProcess(sessionId, agentType);
    pids = proc ? [proc.pid] : pidsRegisteredForSession(sessionId);
  }
  if (pids.length === 0) return [];
  const psOut = (await passHost().psSnapshotLines(["-axo", "pid=,ppid="])).join(
    "\n",
  );
  const pidToPpid = parsePidPpidMap(psOut);
  const tmuxPanes = spawnRegistry.hasEntries()
    ? (
        await passHost()
          .tmuxExec([
            "list-panes",
            "-a",
            "-F",
            "#{session_name} #{pane_pid} #{session_created}",
          ])
          .catch(() => ({ stdout: "" }))
      ).stdout
    : "";
  const startedAt = transcriptStartedAt(filePath);
  const candidates: SpawnerCandidate[] = [];
  for (const pid of pids) {
    const ancestors = collectAncestorPids(pidToPpid, pid);
    const tmuxParent = spawnRegistry.parentForPanes(
      tmuxPanes,
      [pid, ...ancestors],
      startedAt,
    );
    if (tmuxParent) candidates.push({ conversationId: tmuxParent });
    // Claude Code's pid registry first: a plain file read, no subprocess.
    const registrySessionId = resolveSpawnerSessionId(
      ancestors,
      readPidRegistrySessionId,
      sessionId,
    );
    if (registrySessionId) candidates.push({ sessionId: registrySessionId });
    // Then the open-transcript route, which is the only one that can name a
    // codex/gemini/pi spawner (`claude -p` run from a codex exec tool).
    const openTranscripts = await ancestorTranscriptSessionIds(ancestors);
    const openSessionId = resolveSpawnerSessionId(
      ancestors,
      (p) => openTranscripts.get(p) ?? null,
      sessionId,
    );
    if (openSessionId) candidates.push({ sessionId: openSessionId });
    const inherited = await inheritedConversationOfPid(pid);
    if (inherited) candidates.push({ inheritedConversationId: inherited });
    if (candidates.length) break;
  }
  return candidates;
}

export async function resolveSpawnerConversation(
  filePath: string,
  sessionId: string,
  agentType: AgentClientId,
  conversationCache: ConversationCache,
  spawnRegistry: TmuxSpawnRegistry = tmuxSpawnRegistry,
  configDir: string = CONFIG_DIR,
): Promise<string | null> {
  const own = conversationCache[sessionId];
  // A launcher that knew its caller (`cast exec`) declared it: no guessing.
  const declared = declaredSpawnParent(configDir, sessionId);
  if (declared && "sessionId" in declared) {
    const caller = conversationCache[declared.sessionId];
    if (caller && caller !== own) return caller;
  }
  let candidates = spawnerCandidates.get(sessionId);
  if (!candidates) {
    candidates = await walkSpawnerCandidates(
      filePath,
      sessionId,
      agentType,
      spawnRegistry,
    );
    if (candidates.length) spawnerCandidates.set(sessionId, candidates);
  }
  for (const candidate of candidates) {
    // An inherited id comes from an env var, so only one of this machine's own conversations counts.
    const conversationId =
      "conversationId" in candidate
        ? candidate.conversationId
        : "sessionId" in candidate
          ? conversationCache[candidate.sessionId]
          : Object.values(conversationCache).includes(
                candidate.inheritedConversationId,
              )
            ? candidate.inheritedConversationId
            : undefined;
    if (conversationId && conversationId !== own) return conversationId;
  }
  // The conversation the run inherited (session-register hook) comes after the
  // walk: the walk reads the spawner's current session, which an in-pane
  // /resume can have moved off the pane's launch conversation. It catches what
  // the walk cannot see: a run whose process is gone or was reparented. An id
  // comes from an env var, so only one of this machine's own conversations counts.
  if (
    declared &&
    "conversationId" in declared &&
    declared.conversationId !== own &&
    Object.values(conversationCache).includes(declared.conversationId)
  ) {
    return declared.conversationId;
  }
  return null;
}

// Retry a failed create-time resolution on a later sync pass; links
// retroactively via linkSessions (which no-ops if a parent appeared meanwhile).
export async function maybeRetrySpawnLink(
  filePath: string,
  sessionId: string,
  agentType: AgentClientId,
  conversationId: string,
  syncService: SyncService,
  conversationCache: ConversationCache,
): Promise<void> {
  const attempts = spawnLinkAttempts.get(sessionId);
  if (attempts === undefined || attempts >= SPAWN_LINK_MAX_ATTEMPTS) return;
  spawnLinkAttempts.set(sessionId, attempts + 1);
  const parentConvId = await resolveSpawnerConversation(
    filePath,
    sessionId,
    agentType,
    conversationCache,
  ).catch(() => null);
  if (!parentConvId || parentConvId === conversationId) return;
  spawnLinkAttempts.delete(sessionId);
  try {
    await syncService.linkSessions(parentConvId, conversationId);
    log(
      `Linked spawned ${agentType} session ${sessionId.slice(0, 8)} -> parent ${parentConvId.slice(0, 12)} via process ancestry (retry)`,
    );
  } catch (err) {
    log(
      `Failed retroactive spawn link for ${sessionId.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export async function linkPendingNativeChildren(
  parentSessionId: string,
  parentConversationId: string,
  syncService: SyncService,
  conversationCache: ConversationCache,
): Promise<void> {
  for (const [childSessionId, pending] of pendingNativeParents) {
    if (pending.parentSessionId !== parentSessionId) continue;
    const childConversationId = conversationCache[childSessionId];
    if (!childConversationId) continue;
    await syncService.linkSessions(
      parentConversationId,
      childConversationId,
      pending.description,
    );
    pendingNativeParents.delete(childSessionId);
    log(
      `Linked native child ${childSessionId.slice(0, 8)} -> parent ${parentSessionId.slice(0, 8)}${pending.description ? ` (${pending.description})` : ""}`,
    );
  }
}

export function scheduleCodexReviewRetirement(
  filePath: string,
  sessionId: string,
  conversationId: string,
  syncService: SyncService,
  attempt = 0,
): void {
  if (attempt === 0) {
    if (retiringCodexReviews.has(sessionId)) return;
    retiringCodexReviews.add(sessionId);
  }

  setTimeout(
    async () => {
      const writers = await pidsWithFileOpen(filePath);
      if (writers.length > 0 && attempt < 12) {
        scheduleCodexReviewRetirement(
          filePath,
          sessionId,
          conversationId,
          syncService,
          attempt + 1,
        );
        return;
      }
      if (writers.length > 0) {
        retiringCodexReviews.delete(sessionId);
        log(
          `Skipped retiring completed Codex review ${sessionId.slice(0, 8)}: transcript still has a live writer`,
        );
        return;
      }
      try {
        await syncService.killFinishedConversation(conversationId);
        log(
          `Retired completed Codex review ${sessionId.slice(0, 8)} (${conversationId.slice(0, 12)})`,
        );
      } catch (err) {
        log(
          `Failed to retire completed Codex review ${sessionId.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        retiringCodexReviews.delete(sessionId);
      }
    },
    attempt === 0 ? 10_000 : 5_000,
  );
}

// Track tmux sessions spawned by known parent sessions: tmuxSessionName -> parentConversationId
const tmuxSpawnRegistry = new TmuxSpawnRegistry(
  path.join(CONFIG_DIR, "tmux-spawns.json"),
);

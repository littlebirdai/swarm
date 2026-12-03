import * as path from "path";
import type { ConversationCache } from "./daemon-commands/dependencies.js";
import type { SyncService } from "./syncService.js";
import {
  pendingSubagentParents,
  subagentDescriptions,
} from "./transcript-pass-state.js";
import { log } from "./daemon-log.js";
import { isHookRegistration } from "./sessionProcessMatcher.js";
import { SubagentFinishTracker } from "./subagentFinish.js";
import { passHost } from "./transcript-pass-host.js";

export function linkPendingSubagents(
  sessionId: string,
  conversationId: string,
  cache: ConversationCache,
  sync: SyncService,
) {
  for (const link of resolvePendingSubagentLinks(
    sessionId,
    conversationId,
    pendingSubagentParents,
    cache,
  )) {
    sync
      .linkSessions(
        link.parentConvId,
        link.childConvId,
        subagentDescriptions.get(link.childSessionId),
      )
      .then(() => {
        log(
          `Retry: Linked pending subagent ${link.childSessionId.slice(0, 8)} -> parent ${link.parentSessionId.slice(0, 8)}`,
        );
      })
      .catch((linkErr) => {
        log(
          `Retry: Failed to link subagent ${link.childSessionId.slice(0, 8)}: ${linkErr}`,
        );
      });
    pendingSubagentParents.delete(link.childSessionId);
  }
}

/**
 * Resolve which queued subagent→parent links can be established now that
 * `justCreatedSessionId` has been created and cached.
 *
 * Two orderings can leave a subagent orphaned, so both are handled here:
 *  - this session is the PARENT of children still in the pending map, or
 *  - this session is itself a pending CHILD whose parent was created while
 *    our own createConversation await was still in flight (the parent-side
 *    drain ran before we were cached and could not see us).
 *
 * Pure so it can be unit-tested without the daemon's async machinery.
 */
export function resolvePendingSubagentLinks(
  justCreatedSessionId: string,
  justCreatedConvId: string,
  pending: Map<string, string>,
  cache: Record<string, string>,
): Array<{
  parentConvId: string;
  childConvId: string;
  childSessionId: string;
  parentSessionId: string;
}> {
  const links: Array<{
    parentConvId: string;
    childConvId: string;
    childSessionId: string;
    parentSessionId: string;
  }> = [];
  for (const [childSessionId, parentSessionId] of pending) {
    if (parentSessionId === justCreatedSessionId) {
      // We are the parent: link any child already cached.
      const childConvId = cache[childSessionId];
      if (childConvId) {
        links.push({
          parentConvId: justCreatedConvId,
          childConvId,
          childSessionId,
          parentSessionId,
        });
      }
    } else if (childSessionId === justCreatedSessionId) {
      // We are the child: link to our parent if it is now cached.
      const parentConvId = cache[parentSessionId];
      if (parentConvId) {
        links.push({
          parentConvId,
          childConvId: justCreatedConvId,
          childSessionId,
          parentSessionId,
        });
      }
    }
  }
  return links;
}

// Parent session id encoded in a subagent transcript path. Covers both layouts:
// <parent>/subagents/agent-x.jsonl and <parent>/subagents/workflows/<run>/agent-x.jsonl.
export function subagentParentSessionFromPath(
  filePath: string,
): string | undefined {
  const parts = filePath.split(path.sep);
  const idx = parts.lastIndexOf("subagents");
  return idx >= 1 ? parts[idx - 1] : undefined;
}

// A Claude subagent transcript by its place on disk (either layout above). The
// subagent runs inside its parent's process, in the parent's cwd, so it has no
// process of its own: a process lookup for it can only find the PARENT. Holding
// that pid as the subagent's kept a finished subagent heartbeating for as long
// as its parent lived, put the parent's tmux on the subagent's row, and made a
// kill of the subagent's card reap the parent's pane.
export function isSubagentTranscriptPath(
  filePath: string | null | undefined,
): boolean {
  return !!filePath && filePath.split(path.sep).includes("subagents");
}

/** A registry file the daemon wrote (not the SessionStart hook) for a subagent: it can only name the parent's pid. */
export function isDaemonGuessForSubagent(
  reg: unknown,
  jsonlPath: string | null | undefined,
): boolean {
  return !isHookRegistration(reg) && isSubagentTranscriptPath(jsonlPath);
}

/**
 * Strategy C's guess: the agent processes (from `ps aux` lines) whose cwd is the
 * session's project or below it, and those no other session has claimed. A
 * subagent gets none, and its lookup spawns nothing: the only process in its
 * cwd that could match is its parent's.
 */
export async function cwdMatchCandidates(
  jsonlPath: string,
  projectCwd: string,
  read: {
    psLines: () => Promise<string[]>;
    cwds: (pids: number[]) => Promise<Map<number, string | null>>;
    claimedElsewhere: (pid: number) => boolean;
  },
): Promise<{
  candidates: Array<{ pid: number; tty: string }>;
  unclaimed: Array<{ pid: number; tty: string }>;
}> {
  if (isSubagentTranscriptPath(jsonlPath))
    return { candidates: [], unclaimed: [] };
  const agents: Array<{ pid: number; tty: string }> = [];
  for (const line of await read.psLines()) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 7) continue;
    const pid = parseInt(parts[1], 10);
    const tty = parts[6];
    if (isNaN(pid) || tty === "?" || tty === "??") continue;
    agents.push({ pid, tty });
  }
  const cwds = await read.cwds(agents.map((a) => a.pid));
  const candidates = agents
    .filter(({ pid }) => {
      const cwd = cwds.get(pid);
      return !!cwd && (cwd === projectCwd || cwd.startsWith(projectCwd + "/"));
    })
    .map(({ pid, tty }) => ({ pid, tty: passHost().normalizeTty(tty) }));
  return {
    candidates,
    unclaimed: candidates.filter((c) => !read.claimedElsewhere(c.pid)),
  };
}

// When a subagent last wrote to its own transcript, keyed by the PARENT session
// id. A headless child has no pane: it runs as a process inside the parent
// pane's tree, so killing that pane kills the child mid-turn and nobody ever
// reports its result. The hibernation policy reads this to keep such a parent
// live. The transcript path is the only place the parent is named, and
// processSessionFile is the one function every append passes through.
export const subagentActivityByParent = new Map<string, number>();

const SUBAGENT_ACTIVITY_MAX_ENTRIES = 500;

let subagentCoverageLost = false;

export function noteSubagentActivity(
  filePath: string,
  at: number = Date.now(),
): void {
  const parent = subagentParentSessionFromPath(filePath);
  if (!parent) return;
  if (
    !subagentActivityByParent.has(parent) &&
    subagentActivityByParent.size >= SUBAGENT_ACTIVITY_MAX_ENTRIES
  ) {
    subagentCoverageLost = true;
    return;
  }
  subagentActivityByParent.set(
    parent,
    Math.max(at, subagentActivityByParent.get(parent) ?? -Infinity),
  );
}

/** How long since a subagent of `sessionId` produced output. Infinity when the
 *  daemon has never seen one write. */
export function subagentActiveAgoMs(
  sessionId: string,
  now: number = Date.now(),
): number {
  const seen = subagentActivityByParent.get(sessionId);
  return seen === undefined
    ? subagentCoverageLost
      ? NaN
      : Infinity
    : now - seen;
}

/** Test seam: forget every recorded subagent append. */
export function resetSubagentActivityForTests(): void {
  subagentActivityByParent.clear();
  subagentCoverageLost = false;
}

// Marks a finished Task subagent completed after its transcript goes quiet,
// and reopens it when its transcript grows again (subagentFinish.ts).
export const subagentFinish = new SubagentFinishTracker();

import type { OpenTaskReport } from "@codecast/sessions/openTasks";
import {
  type OpenTaskTimes,
  type OpenTaskInfo,
  type PendingTaskCall,
  scanOpenBackgroundTasksInto,
} from "./backgroundTaskScan.js";
import { countingSemaphore } from "./semaphore.js";
import * as fs from "fs";
import { readIngestWindow, readCompleteLinesSync } from "./transcriptWindow.js";
import { timeSyncFs } from "./slowSync.js";
import { snapshotProcessTableAsync } from "./processTable.js";
import { log } from "./daemon-log.js";

export type AgentProcessLookup = {
  pid: (sessionId: string) => number | undefined;
  startedAt: (sessionId: string) => number | undefined;
};

let agentProcess: AgentProcessLookup = {
  pid: () => undefined,
  startedAt: () => undefined,
};

export function bindAgentProcessLookup(lookup: AgentProcessLookup): void {
  agentProcess = lookup;
}

// One-shot handoff from resolveTurnEndStatus / the reconciles to sendAgentStatus:
// the verified open tasks behind the verdict about to be sent.
export const pendingOpenTaskReports = new Map<string, OpenTaskReport[]>();

// Incremental wrapper for scanOpenBackgroundTasks. Turn-end and reconcile both
// consult it, and reconcile runs on every heartbeat. The old version cached by
// file size and re-read the WHOLE transcript on any size change — but the very
// sessions this is called for ("waiting" on background work) are the ones whose
// transcript grows on every tick, so the cache never hit and each heartbeat
// re-materialized a multi-MB file as a JS string (+ its split() array). Measured
// 2026-08-15: one 31MB transcript = +140MB RSS per scan; several live sessions
// pushed daemon phys_footprint to a 934MB peak. JSONL is append-only, so keep the
// scanner's `open` set plus the byte offset consumed and scan only the new
// bytes — same verdict, O(delta) memory. The offset only advances past complete
// lines, so a half-written tail is re-read (not skipped) on the next call. A
// shrink (rotation/rewrite) resets to a full scan.
export const SCAN_CHUNK_BYTES = 4 * 1024 * 1024;
type OpenTaskScanState = {
  offset: number;
  open: Set<string>;
  openedAt: OpenTaskTimes;
  info: Map<string, OpenTaskInfo>;
  pendingCalls: Map<string, PendingTaskCall>;
  sessionId?: string;
};
const openTaskScanCache = new Map<string, OpenTaskScanState>();
/** How far the open task scan has read a transcript (tests and diagnostics). */
export function openTaskScanOffset(transcriptPath: string): number | undefined {
  return openTaskScanCache.get(transcriptPath)?.offset;
}
// `notBefore` is the restart fence: a task armed before it belongs to a
// replaced agent process and is dead however open the transcript says it is
// (see OpenTaskTimes). Callers pass the agent's process start when known.
export function openBackgroundTaskIds(
  transcriptPath: string,
  sessionId?: string,
  notBefore?: number,
): string[] {
  return openBackgroundTasks(transcriptPath, sessionId, notBefore).map(
    (t) => t.id,
  );
}

// The open tasks with what the scanner knows about each (see OpenTaskInfo) —
// the transcript's claim, fenced by process generation but NOT yet checked
// against live processes (verifiedOpenTasks does that).
// The scan state for a transcript, reset when the file shrank or the session
// changed. Shared by the sync scan and the async prime so both advance the
// same offset.
function openTaskScanState(
  transcriptPath: string,
  size: number,
  sessionId?: string,
): OpenTaskScanState {
  let state = openTaskScanCache.get(transcriptPath);
  if (state && (state.offset > size || state.sessionId !== sessionId))
    state = undefined;
  if (!state)
    state = {
      offset: 0,
      open: new Set<string>(),
      openedAt: new Map<string, number>(),
      info: new Map(),
      pendingCalls: new Map(),
      sessionId,
    };
  return state;
}

function consumeOpenTaskChunk(
  state: OpenTaskScanState,
  content: string,
  bytesConsumed: number,
): void {
  scanOpenBackgroundTasksInto(
    state.open,
    content,
    state.sessionId,
    state.openedAt,
    state.info,
    state.pendingCalls,
  );
  state.offset += bytesConsumed;
}

/**
 * Scan a transcript's unscanned bytes for open tasks off the loop, one
 * SCAN_CHUNK_BYTES window per step with a yield between. The heartbeat
 * maintenance path awaits this before the synchronous scan, so the sync scan
 * (which hook paths must keep, they cannot await) only ever covers the delta
 * since the last prime instead of a whole transcript after a restart.
 */
// At most this many transcripts prime at once: each chunk in flight is one
// SCAN_CHUNK_BYTES buffer plus its decoded string, and the warm restart scan
// asks for every recovered session in one tick.
const openTaskPrimeSlots = countingSemaphore(4);
export async function primeOpenTaskScan(
  transcriptPath: string,
  sessionId?: string,
  opts?: { front?: boolean },
): Promise<void> {
  try {
    const size = (await fs.promises.stat(transcriptPath)).size;
    const state = openTaskScanState(transcriptPath, size, sessionId);
    // Cached before the first read, so a synchronous scan that lands while a
    // read is in flight shares this state instead of building its own.
    openTaskScanCache.set(transcriptPath, state);
    // The slot is only for the read. A primed transcript (one stat of work)
    // must not queue behind the fleet's whole transcript reads: after a
    // restart every recovered session is queued at once, and the prompt
    // checks and question card path await a prime before they capture.
    if (state.offset >= size) return;
    await openTaskPrimeSlots.run(
      () => primeOpenTaskScanNow(transcriptPath, state, size),
      opts,
    );
  } catch {
    // unreadable transcript: the sync scan makes the same (empty) claim
  }
}
async function primeOpenTaskScanNow(
  transcriptPath: string,
  state: OpenTaskScanState,
  size: number,
): Promise<void> {
  try {
    while (state.offset < size) {
      const at = state.offset;
      const { content, bytesConsumed } = await readIngestWindow(
        transcriptPath,
        at,
        size - at,
        { step: SCAN_CHUNK_BYTES },
      );
      // A hook path scanned synchronously during the read: it replaced the
      // state or moved the offset past this chunk, so the chunk is already
      // covered. Applying it again replayed its lines after later ones (a
      // task closed later came back open) and left the offset past EOF,
      // which the next sync scan read as a shrink and rescanned in full.
      if (openTaskScanCache.get(transcriptPath) !== state) return;
      if (state.offset !== at) continue;
      if (!bytesConsumed) break; // torn trailing line at EOF
      consumeOpenTaskChunk(state, content, bytesConsumed);
      await new Promise((resolve) => setImmediate(resolve));
    }
  } catch {
    // unreadable transcript: the sync scan makes the same (empty) claim
  }
}

export function openBackgroundTasks(
  transcriptPath: string,
  sessionId?: string,
  notBefore?: number,
): OpenTaskInfo[] {
  try {
    const size = fs.statSync(transcriptPath).size;
    const state = openTaskScanState(transcriptPath, size, sessionId);
    if (size > state.offset) {
      // Chunked, not one read of (size - offset): the FIRST scan of a session
      // covers the whole transcript, and at boot the daemon first-scans every
      // waiting session back to back — one-shot reads made that a ~500MB burst.
      // A window caps per-scan memory at SCAN_CHUNK_BYTES regardless of file
      // size, and a line longer than the window grows it one window at a time
      // (readCompleteLinesSync), never to the whole remaining file. Each pass
      // consumes only complete lines; the partial tail is re-read next call.
      timeSyncFs("openBackgroundTasks", transcriptPath, () => {
        const fd = fs.openSync(transcriptPath, "r");
        // One buffer for every window of this scan, not one per window.
        const buffer = Buffer.allocUnsafe(
          Math.min(SCAN_CHUNK_BYTES, size - state.offset),
        );
        try {
          while (state.offset < size) {
            const { content, bytesConsumed } = readCompleteLinesSync(
              fd,
              state.offset,
              size - state.offset,
              { step: SCAN_CHUNK_BYTES, buffer },
            );
            if (!bytesConsumed) break; // torn trailing line at EOF -> defer to next call
            consumeOpenTaskChunk(state, content, bytesConsumed);
          }
        } finally {
          fs.closeSync(fd);
        }
      });
      openTaskScanCache.set(transcriptPath, state);
    }
    const infoFor = (id: string): OpenTaskInfo =>
      state!.info.get(id) ?? { id, kind: "background" };
    if (notBefore === undefined) return [...state.open].map(infoFor);
    // 60s of slack: the process start comes from ps etime (1s resolution) and
    // the transcript stamps come from the agent's own clock.
    const fence = notBefore - 60_000;
    return [...state.open]
      .filter((id) => {
        const at = state!.openedAt.get(id);
        return at === undefined || at >= fence;
      })
      .map(infoFor);
  } catch {
    return []; // unreadable transcript -> no claim of open work
  }
}

// The harness runs every shell-backed task (a background Bash, a command it
// moved to the background on timeout, a Monitor's script) as a direct child of
// the agent process, wrapped as
//   /bin/bash -c source <snapshot> … && eval '<command>' < /dev/null && pwd -P >| …
// so a task is alive exactly while such a child exists. The transcript alone
// cannot tell: the harness loses a completion notice now and then (a promoted
// command whose notice never got written parked its session "waiting" on
// every settle for hours, 2026-08-17), and a task that dies with its process
// gets no notice either. Checking the process table turns "waiting" from a
// scrape into a claim we verified.
//
// The snapshot is refreshed in the background (one `ps` for the whole machine,
// at most every PROCESS_SNAPSHOT_TTL_MS) and read synchronously by the settle
// paths, which are sync; a consumer that finds no snapshot yet trusts the
// transcript. Failure modes are biased toward "alive": no snapshot, no known
// agent pid, a workflow task (no shell), a command we cannot turn into a
// needle, a task younger than the snapshot — all count as open. Only a task
// that is older than a successful snapshot and has no matching child of a
// known agent pid is called dead.
export type ProcessSnapshot = {
  at: number;
  procs: Array<{
    pid: number;
    ppid: number;
    command: string;
    startedAt?: string;
  }>;
};
const PROCESS_SNAPSHOT_TTL_MS = 15_000;
export let processSnapshot: ProcessSnapshot | undefined;
let processSnapshotInFlight = false;
export function ensureProcessSnapshotFresh(): void {
  if (processSnapshotInFlight) return;
  if (
    processSnapshot &&
    Date.now() - processSnapshot.at < PROCESS_SNAPSHOT_TTL_MS
  )
    return;
  processSnapshotInFlight = true;
  const startedAt = Date.now();
  // One `ps` invocation for the whole CLI lives in processTable.ts. An empty
  // table means the spawn failed or timed out, and the previous snapshot is
  // better than none: consumers stay lenient either way.
  void snapshotProcessTableAsync({ timeout: 10_000 }).then((procs) => {
    processSnapshotInFlight = false;
    if (procs.length > 0) processSnapshot = { at: startedAt, procs };
  });
}

// The fragment of the harness wrapper that names this task's command: the
// literal `eval '` followed by the command up to its first single quote or
// newline (the harness escapes quotes in more than one style across versions,
// so the needle stops before them). Undefined when nothing usable remains.
export function taskProcessNeedle(
  command: string | undefined,
): string | undefined {
  if (!command) return undefined;
  const cut = command.search(/['\n]/);
  const prefix = (cut >= 0 ? command.slice(0, cut) : command).slice(0, 80);
  return prefix.trim() ? `eval '${prefix}` : undefined;
}
// A task just armed may not be in a snapshot taken moments before it — and the
// transcript's clock and the daemon's are close but not identical.
const TASK_PROCESS_GRACE_MS = 30_000;
export function verifyOpenTasks(
  tasks: OpenTaskInfo[],
  snapshot: ProcessSnapshot | undefined,
  agentPid: number | undefined,
): { alive: OpenTaskInfo[]; dead: OpenTaskInfo[] } {
  if (!snapshot || agentPid === undefined) return { alive: tasks, dead: [] };
  // Children of the agent (and their children — one indirection of slack in
  // case a wrapper ever sits between).
  const byPid = new Map(snapshot.procs.map((p) => [p.pid, p]));
  const isUnderAgent = (pid: number): boolean => {
    let cur = byPid.get(pid);
    for (let depth = 0; cur && depth < 2; depth++) {
      if (cur.ppid === agentPid) return true;
      cur = byPid.get(cur.ppid);
    }
    return false;
  };
  const alive: OpenTaskInfo[] = [];
  const dead: OpenTaskInfo[] = [];
  for (const t of tasks) {
    if (t.kind === "workflow") {
      alive.push(t);
      continue;
    }
    const needle = taskProcessNeedle(t.command);
    if (!needle) {
      alive.push(t);
      continue;
    }
    if (
      t.openedAt !== undefined &&
      t.openedAt > snapshot.at - TASK_PROCESS_GRACE_MS
    ) {
      alive.push(t);
      continue;
    }
    const found = snapshot.procs.some(
      (p) => p.command.includes(needle) && isUnderAgent(p.pid),
    );
    (found ? alive : dead).push(t);
  }
  return { alive, dead };
}
// The published shape: first line of the command only, no scan-private fields.
export function toOpenTaskReports(tasks: OpenTaskInfo[]): OpenTaskReport[] {
  return tasks.map(({ openedAt: _openedAt, command, ...rest }) => ({
    ...rest,
    ...(command
      ? {
          command: (command.split("\n").find((l) => l.trim()) ?? "")
            .trim()
            .slice(0, 200),
        }
      : {}),
  }));
}

// The open tasks the daemon will vouch for: transcript-open, generation-fenced,
// process-checked. Kicks a snapshot refresh so the NEXT call sees fresh
// processes; this call reads whatever snapshot exists.
export function verifiedOpenTasks(
  transcriptPath: string,
  sessionId: string,
): OpenTaskInfo[] {
  ensureProcessSnapshotFresh();
  const scanned = openBackgroundTasks(
    transcriptPath,
    sessionId,
    agentProcess.startedAt(sessionId),
  );
  if (scanned.length === 0) return scanned;
  const { alive, dead } = verifyOpenTasks(
    scanned,
    processSnapshot,
    agentProcess.pid(sessionId),
  );
  if (dead.length) {
    log(
      `[OPEN-TASKS] ${sessionId.slice(0, 8)} ${dead.length} task(s) open in the transcript but no shell under pid ${agentProcess.pid(sessionId)}: ${dead.map((t) => `${t.id}${t.description ? ` (${t.description})` : ""}`).join(", ")}`,
    );
  }
  return alive;
}

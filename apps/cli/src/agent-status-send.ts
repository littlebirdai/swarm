import { hibernationInFlight } from "./resume-state.js";
import type { PermissionMode } from "./daemon-commands/dependencies.js";
import { SETTLE_VERDICT_STATUSES } from "@codecast/sessions/agentStatus";
import { SyncService } from "./syncService.js";
import {
  readInventoryAsync,
  toInvocableList,
} from "./capabilities/inventory.js";
import { ScanCancelled } from "./scanBatch.js";
import type { AgentStatus } from "@codecast/sessions/agentStatus";
import type { OpenTaskReport } from "@codecast/sessions/openTasks";
import { log, logConvexFailure } from "./daemon-log.js";
import { pendingOpenTaskReports } from "./open-task-verification.js";
import { hookServerHost } from "./hook-server-host.js";
import { skillsSyncedConversations } from "./hook-status-ingress.js";
import {
  lastAgentStatusSentAt,
  lastSentAgentStatus,
  lastWorkingStatusSent,
  WORKING_STATUS_THROTTLE_MS,
  statusFlipStartsTurn,
  markTurnStarted,
  turnCompletedAtBySession,
} from "./turn-markers.js";

/**
 * The `/` menu inventory: skills + commands, project over user on a name clash.
 *
 * Delegates to the capability scanner, which reads the same directories plus
 * everything else a machine has (plugins, MCP, codex, cursor). The bespoke
 * walker that lived here was the scanner's ancestor; `toInvocableList` was
 * verified byte-identical against it on a real machine before the repoint, and
 * keeping both meant every frontmatter quirk had to be fixed twice.
 */
//
// Async, one scan per project per window. The scan walks the whole capability
// tree and held the loop up to 1.8s per project when it ran synchronously
// (2026-09-02); session discovery asks for the same project once per
// conversation and the boot sweep asks for every project on disk, so callers
// inside a window share one in flight promise.
type InvocableSkill = { name: string; description: string };

const SKILLS_SCAN_TTL_MS = 5 * 60_000;

const skillsScanMemo = new Map<
  string,
  { at: number; value: Promise<InvocableSkill[]> }
>();

const skillsScanGood = new Map<string, InvocableSkill[]>();

let skillsScanGeneration = 0;

export function readAvailableSkills(
  projectPath?: string,
): Promise<InvocableSkill[]> {
  const home = process.env.HOME || "";
  const key = `${home}\0${projectPath ?? ""}`;
  const memo = skillsScanMemo.get(key);
  if (memo && Date.now() - memo.at < SKILLS_SCAN_TTL_MS)
    return skillsScanGood.has(key)
      ? Promise.resolve(skillsScanGood.get(key)!)
      : memo.value;
  const generation = skillsScanGeneration;
  const value = readInventoryAsync(home, projectPath).then((inventory) => {
    if (generation !== skillsScanGeneration)
      throw new ScanCancelled("skills scan reset");
    if (inventory.unreadable.length)
      throw new Error("skills inventory unavailable");
    const skills = toInvocableList(inventory);
    skillsScanGood.set(key, skills);
    return skills;
  });
  const entry = { at: Date.now(), value };
  skillsScanMemo.set(key, entry);
  void value.catch(() => {
    if (skillsScanMemo.get(key) === entry) skillsScanMemo.delete(key);
  });
  const good = skillsScanGood.get(key);
  return good ? Promise.resolve(good) : value;
}

export function resetSkillsScanMemoForTests(): void {
  skillsScanGeneration++;
  skillsScanMemo.clear();
  skillsScanGood.clear();
}

export function syncSkillsForConversation(
  conversationId: string,
  projectPath: string | undefined,
  syncService: SyncService,
): void {
  if (skillsSyncedConversations.has(conversationId)) return;
  skillsSyncedConversations.add(conversationId);
  void (async () => {
    const allSkills = await readAvailableSkills(projectPath);
    if (allSkills.length === 0) return;
    syncService
      .setAvailableSkills(conversationId, JSON.stringify(allSkills))
      .catch(logConvexFailure);
    if (projectPath) {
      const globalSkills = await readAvailableSkills();
      const globalNames = new Set(globalSkills.map((s) => s.name));
      const projectOnly = allSkills.filter((s) => !globalNames.has(s.name));
      if (projectOnly.length > 0) {
        syncService
          .setAvailableSkills(
            undefined,
            JSON.stringify(projectOnly),
            projectPath,
          )
          .catch(logConvexFailure);
      }
    }
  })().catch((err) =>
    log(
      `Skills sync failed for ${conversationId}: ${err instanceof Error ? err.message : String(err)}`,
    ),
  );
}

// Idle/needs-input notifications are NOT sent from here: the server owns them
// (notifications.checkNeedsInput, scheduled off the status write this makes),
// because "needs input" is a composite verdict — status + idle grace + queued
// messages + open polls — that only the server can evaluate, and doing it
// there covers every path (hook, watcher fallback, codex app-server) exactly
// when the web inbox's idle sound fires. The daemon still sends
// permission_request notifications where it detects the prompt (it holds the
// tool context the server lacks).
export function sendAgentStatus(
  syncService: SyncService,
  conversationId: string,
  sessionId: string,
  status: AgentStatus,
  clientTs?: number,
  permissionMode?: PermissionMode,
  // The status is our own presumption (a paste just went in, so "thinking"),
  // not something a hook or the pane reported. The server paints it but does
  // not take it as proof that injected messages landed.
  presumed?: boolean,
  // hibernatedAt stamps or clears the park on managed_sessions in the same
  // write as the status: `now` when the pass parks the pane, null when a resume
  // brings it back.
  //
  // sessionBoundary marks a settle produced by a lifecycle event rather than by
  // a turn ending (see HookStatusData). Only the hook path sets it, and the
  // server clears it on every write that does not, so a boundary can never
  // outlive the settle it describes.
  opts?: { hibernatedAt?: number | null; sessionBoundary?: boolean },
): void {
  if (hookServerHost().isSupersededAppServerSession(sessionId, conversationId))
    return;
  if (!presumed) hookServerHost().keystrokeInference().cancel(sessionId);
  lastAgentStatusSentAt.set(sessionId, Date.now());
  const prevStatus = lastSentAgentStatus.get(sessionId);
  const parking = hibernationInFlight.get(sessionId);
  if (parking && prevStatus !== status) parking.cancel();
  const isTransition = prevStatus !== status;
  // The throttle drops redundant "working" re-sends. A write carrying a park
  // stamp is never redundant: dropping it would leave hibernated_at set on a
  // session that is back at work.
  if (
    status === "working" &&
    !permissionMode &&
    !isTransition &&
    opts?.hibernatedAt === undefined
  ) {
    const last = lastWorkingStatusSent.get(sessionId) ?? 0;
    if (Date.now() - last < WORKING_STATUS_THROTTLE_MS) return;
  }
  if (status === "working") {
    lastWorkingStatusSent.set(sessionId, Date.now());
  }
  // Settled → active spends every settle verdict from before it — except off a
  // declared "dormant"/"done" (see statusFlipStartsTurn), where the flip may be
  // the session's own background machinery and the genuine wake moves the mark
  // as a delivered user turn instead. Only the transition counts, so the 10s
  // working re-sends inside a turn never move the mark.
  if (statusFlipStartsTurn(prevStatus, status)) {
    markTurnStarted(sessionId, Date.now());
  }
  lastSentAgentStatus.set(sessionId, status);
  // The open-task report a settle just computed rides along with its verdict;
  // any other status drops it (a turn start makes the parked picture moot).
  const openTasks = pendingOpenTaskReports.get(sessionId);
  pendingOpenTaskReports.delete(sessionId);
  const withTasks =
    openTasks !== undefined && SETTLE_STATUSES_WITH_TASKS.has(status);
  const payload: PendingStatusPayload = {
    conversationId,
    status,
    permissionMode,
    openTasks: withTasks ? openTasks : undefined,
  };
  // The turn stamp rides EVERY settle of that turn, not only the Stop that
  // minted it: a session the harness keeps alive for background work settles as
  // "waiting" and then re-publishes that same status on the reconciles, so
  // without the stamp the server sees one unchanging status across two turns
  // and the second turn never announces its completion (ct-49533).
  const settled = status === "idle" || SETTLE_VERDICT_STATUSES.has(status);
  const settle = {
    sessionBoundary: opts?.sessionBoundary,
    turnCompletedAt: settled
      ? turnCompletedAtBySession.get(sessionId)
      : undefined,
  };
  void hookServerHost().serializeSessionStatus(
    sessionId,
    async () => {
      if (
        status === "hibernated" &&
        !hookServerHost().hibernatedSessions().has(sessionId)
      )
        return false;
      const acknowledged = await syncService.updateSessionAgentStatus(
        conversationId,
        status,
        clientTs,
        payload.permissionMode,
        payload.openTasks,
        presumed,
        opts?.hibernatedAt,
        settle,
      );
      if (acknowledged && payload.openTasks !== undefined) {
        lastOpenTasksSentJson.set(sessionId, JSON.stringify(payload.openTasks));
      }
      return acknowledged;
    },
    "status",
    payload,
  );
  if (withTasks) {
    lastOpenTasksSentJson.set(sessionId, JSON.stringify(openTasks));
  }
}

const lastOpenTasksSentJson = new Map<string, string>();

// True when the report a settle just computed differs from the last one sent
// for this session — a settle whose STATUS is unchanged (idle → idle again,
// a re-declared "done") still has to publish a report that moved, or the
// server keeps drawing a watch that has since ended.
export function pendingOpenTasksChanged(sessionId: string): boolean {
  const pending = pendingOpenTaskReports.get(sessionId);
  if (pending === undefined) return false;
  return JSON.stringify(pending) !== lastOpenTasksSentJson.get(sessionId);
}

// Whether the session's last settle found background work still running
// (verifiedOpenTasks checks the process table), whatever label it settled
// under: a declared "dormant" or "done" outranks "waiting" in the status but
// leaves the tasks alive inside the agent's tree, where any teardown kills them.
export function hasOpenBackgroundWork(sessionId: string): boolean {
  if (lastSentAgentStatus.get(sessionId) === "waiting") return true;
  const reported = lastOpenTasksSentJson.get(sessionId);
  return reported !== undefined && reported !== "[]";
}

export const SETTLE_STATUSES_WITH_TASKS: ReadonlySet<string> = new Set([
  "idle",
  "waiting",
  "dormant",
  "done",
]);

export type PendingStatusPayload = {
  conversationId: string;
  status: AgentStatus;
  permissionMode?: PermissionMode;
  openTasks?: OpenTaskReport[];
};

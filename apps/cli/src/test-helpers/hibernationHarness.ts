import { readFileSync } from "node:fs";
import path from "node:path";
import {
  ACTIVE_AGENT_STATUSES,
  DECLARED_VERDICT_STATUSES,
  MID_TURN_AGENT_STATUSES,
  SETTLE_VERDICT_STATUSES,
} from "@codecast/sessions/agentStatus";
import * as policy from "../hibernation.js";
import * as memoryParking from "../memory-parking.js";
import { functionBlock } from "./sourceRegion.js";
import { withTmuxSession } from "../tmuxRoute.js";

const names = [
  "collectHibernationCandidates",
  "hibernationRefusalReason",
  "hibernateSessionNow",
  "runHibernationPass",
  "attemptHibernation",
  "previewHibernation",
  "refuseTarget",
  "takeTargetRefusal",
  "hibernationLocalUnchanged",
  "trackSessionPaneForTests",
  "sessionParkStateForTests",
  "setSyncServiceForTests",
  "wakeStatusAfterPark",
  "clearHibernationPark",
  "forgetHibernationPark",
  "clearSessionTrackingForKill",
  "subagentParentSessionFromPath",
  "noteSubagentActivity",
  "subagentActiveAgoMs",
  "resetSubagentActivityForTests",
  "sendAgentStatus",
  "markTurnStarted",
  "statusFlipStartsTurn",
  "reapOneTerminal",
  "withTmuxLock",
  "knownAgentStatus",
] as const;

const sourceFiles = [
  "../daemon.ts",
  "../subagent-links.ts",
  "../hibernation-pass.ts",
  "../hibernation-park.ts",
  "../hibernation-target.ts",
  "../orphan-reaper.ts",
  "../agent-status-send.ts",
  "../turn-markers.ts",
  "../hook-status-ingress.ts",
];

type ProductionModules = typeof import("../daemon.js") &
  typeof import("../subagent-links.js") &
  typeof import("../hibernation-pass.js") &
  typeof import("../hibernation-park.js") &
  typeof import("../hibernation-target.js") &
  typeof import("../orphan-reaper.js") &
  typeof import("../agent-status-send.js") &
  typeof import("../turn-markers.js") &
  typeof import("../hook-status-ingress.js");
type PublicNames = Extract<(typeof names)[number], keyof ProductionModules>;
type HarnessApi = Pick<ProductionModules, PublicNames> & {
  reapOneTerminal(
    sessionId: string,
    tmux: string,
    convId: string | undefined,
    idleHours: number,
    opts?: { parkAs?: "idle" | "hibernated" },
  ): Promise<boolean>;
  sendAgentStatus(...args: unknown[]): void;
  state: {
    resumeInFlight: Map<string, Promise<boolean>>;
    resumeSessionCache: Map<string, string>;
    lastSentAgentStatus: Map<string, string>;
    managedHeartbeatSessions: Set<string>;
    tmuxTargetLocks: Map<string, Promise<void>>;
  };
};

export function createHibernationHarness() {
  const source = sourceFiles
    .map((file) => readFileSync(new URL(file, import.meta.url), "utf8"))
    .join("\n");
  const effects: Array<{ kind: string; args: unknown[] }> = [];
  const record =
    (kind: string) =>
    (...args: unknown[]) => {
      effects.push({ kind, args });
    };
  const forbidden =
    (kind: string) =>
    (...args: unknown[]): never => {
      record(kind)(...args);
      throw new Error(`Unexpected IO: ${kind}`);
    };
  const deps = {
    ...policy,
    path,
    ACTIVE_AGENT_STATUSES,
    DECLARED_VERDICT_STATUSES,
    MID_TURN_AGENT_STATUSES,
    SETTLE_VERDICT_STATUSES,
    isSupersededAppServerSession: () => false,
    keystrokeInference: { cancel: () => {} },
    serializeSessionStatus: (_id: string, fn: () => Promise<unknown>) => fn(),
    hasTmux: () => true,
    withTmuxSession,
    log: record("log"),
    reaperLog: record("log"),
    stopCodexPermissionPoller: record("poller-stop"),
    heartbeatSupervisor: { memoryParkingBudget: async () => undefined },
    tmuxExec: forbidden("terminal"),
    killTmuxSessionAndTree: forbidden("kill"),
    tmuxPaneCwd: forbidden("cwd"),
    releaseSessionWorktree: forbidden("gc"),
    classifyLivePaneFor: forbidden("classify"),
    detectSessionAgentType: forbidden("agent-type"),
    readConversationCache: () => ({}),
    // No hook status files in this world: the status is what the daemon last sent.
    agentStatusOnDisk: () => undefined,
    memoryParking,
    productionHibernationIo: Object.fromEntries(
      [
        "policy",
        "tmuxSessions",
        "awakeIdleMs",
        "subagentActiveAgoMs",
        "conversationIds",
        "askSidecarMtimeMs",
        "transcriptLastRealMs",
        "lifecycle",
        "canReapPidTree",
        "deliveryActive",
        "park",
        "now",
      ].map((key) => [key, forbidden(`production-${key}`)]),
    ),
    summarizeReapSkips: (skips: string[]) => skips.join(","),
  };
  const maps = [
    "resumeSessionCache",
    "lastSentAgentStatus",
    "lastResumeAt",
    "lastHeartbeatLogged",
    "subagentActivityByParent",
    "sessionProcessCache",
    "resumeInFlight",
    "resumeInFlightStarted",
    "lastWorkingStatusSent",
    "turnStartedAt",
    "lastAgentStatusSentAt",
    "turnCompletedAtBySession",
    "pendingOpenTaskReports",
    "lastOpenTasksSentJson",
    "tmuxTargetLocks",
    "hibernationInFlight",
    "hibernationEvidenceJobs",
    "hibernationRetryAt",
    "expectedHibernationExits",
    "pendingHibernationStamps",
    "hibernationStampCleared",
    "lastTargetRefusal",
  ]
    .map((name) => `const ${name} = new Map();`)
    .join("\n");
  const sets = [
    "managedHeartbeatSessions",
    "hibernatedSessions",
    "restartingSessionIds",
    "abandonedEvidenceJobs",
  ]
    .map((name) => `const ${name} = new Set();`)
    .join("\n");
  const body = names
    .map((name) => functionBlock(source, name).text.replace(/^export /, ""))
    .join("\n");
  const hostAccessors = new Set<string>();
  const hostMembers = new Set<string>();
  for (const [, accessor, member] of body.matchAll(
    /\b(\w+Host)\(\)\s*\.(\w+)/g,
  )) {
    hostAccessors.add(accessor!);
    hostMembers.add(member!);
  }
  const hostEntries = [...hostMembers].map((member) => {
    const setterOf = /^set([A-Z]\w*)$/.exec(member)?.[1];
    if (setterOf) {
      const name = setterOf[0]!.toLowerCase() + setterOf.slice(1);
      return `${member}: (value) => { ${name} = value; }`;
    }
    return `${member}: typeof ${member} === "function" ? ${member} : () => ${member}`;
  });
  const hosts = [
    `const fakeHost = { ${hostEntries.join(", ")} };`,
    ...[...hostAccessors].map(
      (accessor) => `const ${accessor} = () => fakeHost;`,
    ),
  ].join("\n");
  const code = new Bun.Transpiler({ loader: "ts" }).transformSync(`
    ${maps}
    ${sets}
    let syncServiceRef = null;
    const SUBAGENT_ACTIVITY_MAX_ENTRIES = 500;
    const WORKING_STATUS_THROTTLE_MS = 10_000;
    const TMUX_LOCK_WAIT_MS = 60_000;
    const HIBERNATION_ATTEMPT_TIMEOUT_MS = 15_000;
    const HIBERNATE_ABANDONED_EVIDENCE_MAX = 4 * HIBERNATE_MAX_PER_PASS;
    const SETTLE_STATUSES_WITH_TASKS = new Set(["idle", "waiting", "dormant", "done"]);
    const stopManagedSessionHeartbeat = (id) => managedHeartbeatSessions.delete(id);
    ${body}
    ${hosts}
    return { ${names.join(",")}, state: { resumeInFlight, resumeSessionCache, lastSentAgentStatus, managedHeartbeatSessions, tmuxTargetLocks } };
  `);
  const api = new Function(...Object.keys(deps), code)(
    ...Object.values(deps),
  ) as HarnessApi;
  return { ...api, effects };
}

import path from "node:path";

export const DAEMON_SOURCE_FILES = [
  "daemon.ts",
  "account-usage-maintenance.ts",
  "agent-status-send.ts",
  "app-server-persistence.ts",
  "app-server-registry.ts",
  "auto-resume-inner.ts",
  "auto-resume.ts",
  "claude-transcript-pass.ts",
  "claude-transcript-steps.ts",
  "codex-transcript-pass.ts",
  "command-claims.ts",
  "conversation-teardown.ts",
  "cursor-transcript-pass.ts",
  "daemon-heartbeat.ts",
  "daemon-version-check.ts",
  "daemon-watchdog.ts",
  "delta-transcript-pass.ts",
  "disclaim-prefix.ts",
  "gemini-opencode-transcript-pass.ts",
  "git-plane-sweeps.ts",
  "git-sweep-host.ts",
  "heartbeat-fields.ts",
  "heartbeat-host.ts",
  "heartbeat-maintenance.ts",
  "hibernation-park.ts",
  "hibernation-pass.ts",
  "hibernation-target.ts",
  "hook-server-host.ts",
  "hook-server.ts",
  "hook-status-ingress.ts",
  "loop-freeze-probe.ts",
  "orphan-reap-policy.ts",
  "orphan-reaper.ts",
  "permission-mode-step.ts",
  "project-path-repair.ts",
  "reaper-host.ts",
  "repo-mirror-publish.ts",
  "resource-governor.ts",
  "resume-host.ts",
  "resume-launch.ts",
  "resume-live-target.ts",
  "resume-state.ts",
  "resume-transcript-rules.ts",
  "session-repair.ts",
  "spawn-links.ts",
  "stale-session-revive.ts",
  "started-stub-adoption.ts",
  "subagent-links.ts",
  "transcript-file-head.ts",
  "transcript-pass-host.ts",
  "transcript-pass-state.ts",
  "transcript-pass-support.ts",
  "turn-markers.ts",
  "watchdog-host.ts",
  "watchdog-reconciliation.ts",
  "wip-snapshots.ts",
];

export async function loadDaemonExports(
  loadDir: string,
): Promise<Record<string, any>> {
  const daemonModules: Array<Record<string, any>> = [];
  for (const file of DAEMON_SOURCE_FILES)
    daemonModules.push(await import(path.join(loadDir, file)));
  const daemonScope = Object.assign(
    {},
    ...daemonModules.map((module) => module.fixtureScope ?? {}),
  );
  const daemonExports: Record<string, any> = Object.assign(
    {},
    ...daemonModules,
    daemonScope,
  );
  const writer = daemonExports.transcriptWriter;
  return {
    ...daemonExports,
    fixtureCustody: {
      acceptedPending: writer.custody.accepted,
      acceptedPendingOwners: writer.custody.owners,
      geminiSyncedCounts: daemonExports.geminiSyncedCounts,
      opencodeSyncedCounts: daemonExports.opencodeSyncedCounts,
      transcriptRetryOwners: daemonExports.transcriptRetryOwners,
      reserveTranscriptReceipts: (s: any, c: any, e: any) =>
        writer.custody.reserve(s, c, e),
      ingestStat: daemonExports.ingestStat,
      receiptAccounting: () => ({
        count: writer.custody.count,
        bytes: writer.custody.bytes,
        reserved: writer.custody.reserved,
        reservedBytes: writer.custody.reservedBytes,
      }),
    },
    fixtureCore: {
      publishPendingTranscript: writer.publishPending,
      retainedPendingWeights: writer.retainedWeights,
      pruneAcceptedTranscript: writer.prune,
      saveDaemonState: daemonScope.saveDaemonState,
      handleAuthFailure: daemonScope.handleAuthFailure,
      resetAuthFailureCount: daemonScope.resetAuthFailureCount,
      piSyncedSigs: daemonExports.piSyncedSigs,
    },
    fixtureRetry: {
      transcriptRetryOwners: daemonExports.transcriptRetryOwners,
      saveDaemonState: daemonScope.saveDaemonState,
    },
    fixtureReview: {
      planModeTaskMap: daemonExports.planModeTaskMap,
      permissionJustResolved: daemonScope.permissionJustResolved,
      bakImageRecoveryDone: daemonExports.bakImageRecoveryDone,
    },
    fixtureThreads: {
      appServerThreads: daemonExports.appServerThreads,
      persistedAppServerThreads: daemonExports.persistedAppServerThreads,
      pendingAppServerForkParents: daemonScope.pendingAppServerForkParents,
    },
    fixtureReceipts: {
      acceptedPending: writer.custody.accepted,
      pruneAcceptedTranscript: writer.prune,
    },
  };
}

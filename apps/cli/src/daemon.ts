#!/usr/bin/env node
import {
  appServerThreads,
  sessionProcessCache,
  startedSessionTmux,
  persistedAppServerThreads,
  type HookStatusData,
  lastHookStatus,
  syncStats,
  type DaemonState,
  pendingInteractivePrompts,
  appServerConversations,
  type PersistedAppServerThreadRecord,
  planModeSynced,
  planModePlanMap,
  planModeTaskMap,
  type PendingMessages,
  STARTED_SESSION_TTL_MS,
  idleTimers,
  subagentDescriptions,
  pendingSubagentParents,
  planHandoffChildren,
} from "./transcript-pass-state.js";
import {
  gitPlaneHeartbeatPayload,
  sweepGitPlaneFleet,
  pollGitActivity,
  runLevelSweep,
} from "./git-plane-sweeps.js";
import {
  sweepWipSnapshots,
  sessionCwdCache,
  requestPromptSnapshot,
  requestTurnSnapshot,
  collectGitSweepTargets,
  takeTurnSnapshot,
} from "./wip-snapshots.js";
import { bindGitSweepHost } from "./git-sweep-host.js";
import {
  managedHeartbeatSessions,
  resumeInFlight,
  resumeInFlightStarted,
  resumeSessionCache,
  resumeFatalReasons,
  hibernationInFlight,
  accountLifecycleGate,
  CLAUDE_SPAWN_CREDENTIAL_GRACE_MS,
  RESUME_IN_FLIGHT_TIMEOUT_MS,
  type OwnerInfo,
  type ResumeOwnerVerdict,
  lastResumeAt,
  type HibernationReservation,
  expectedHibernationExits,
  type HibernationExit,
  type StartedPaneState,
  fatalPaneSince,
} from "./resume-state.js";
import { repairAttempts, repairAndResumeSession } from "./session-repair.js";
import {
  resolveLiveTmuxTarget,
  scrubTmuxGlobalEnv,
  assertClaudePersistencePin,
  resumeAllowed,
} from "./resume-live-target.js";
import { buildClaudeResumeCommand, resumeLaunchLine } from "./resume-launch.js";
import { autoResumeSession } from "./auto-resume.js";
import {
  conversationUsesCodexAppServer,
  isMissingAppServerThreadError,
  heldFatal,
  UUID_JSONL_RE,
} from "./resume-transcript-rules.js";
import type { autoResumeSessionInner } from "./auto-resume-inner.js";
import { repairProjectPaths } from "./project-path-repair.js";
import { bindResumeHost } from "./resume-host.js";
import { pidsWithFileOpen, trackTmuxSpawns } from "./spawn-links.js";
import {
  isDaemonGuessForSubagent,
  cwdMatchCandidates,
  subagentActiveAgoMs,
  subagentActivityByParent,
  subagentFinish,
} from "./subagent-links.js";
import {
  readFileHeadLines,
  readCodexSessionMetaHead,
  readFileHead,
} from "./transcript-file-head.js";
import {
  grokSessionCwdFromTranscriptPath,
  type CloudMirrorSource,
  processTranscriptDeltaSession,
  processPiSession,
  processGrokSession,
  processMuseSession,
  processAntigravitySession,
} from "./delta-transcript-pass.js";
import {
  type RawMessage,
  syncLiveMessages,
  transcriptRetryOwners,
  transcriptLastFailure,
  liveTranscriptRetries,
  executeRetryOperation,
} from "./transcript-pass-support.js";
import {
  opencodeServerInstance,
  processGeminiSession,
  processOpencodeSession,
} from "./gemini-opencode-transcript-pass.js";
import { processSessionFile } from "./claude-transcript-pass.js";
import {
  processCursorTranscriptFile,
  processCursorSession,
} from "./cursor-transcript-pass.js";
import {
  codexRolloutCwd,
  processCodexSession,
} from "./codex-transcript-pass.js";
import { bindTranscriptPassHost } from "./transcript-pass-host.js";
import { WorkerUnavailable } from "./workers/worker-errors.js";
import {
  workerHealthFields,
  type WorkerHealthFields,
} from "@codecast/machines/worker-health";
import * as memoryParking from "./memory-parking.js";
import {
  commandLogContext,
  executeRemoteCommand,
  settleCopyRuns,
} from "./daemon-commands/dispatch.js";
import { abortCopies } from "./daemon-commands/cloud.js";
import {
  BOOT_ID,
  discardPrimedClaim,
  dropClaim,
  heldClaimCount,
  holdClaim,
  primeCommandClaims,
  releaseHeldClaims,
  releaseStrandedCommandClaims,
  takePrimedClaim,
} from "./command-claims.js";
import type {
  DaemonCommandDeps,
  ConversationCache,
  GitInfo,
  LogLevel,
  RemoteLog,
  PermissionMode,
  PermissionModeIo,
  PermissionModeStep,
  StartedSessionInfo,
  SessionFileInfo,
  ClaudeSessionInfo,
} from "./daemon-commands/dependencies.js";
import { LOGIN_PATH_FILENAME } from "./loginShellPath.js";
import { ClaudeSdkBackend } from "./claudeSdk/backend.js";
import { sdkBackendRefusal } from "./claudeSdk/select.js";
import { stepTimer } from "./stepTimer.js";
import {
  backendSwitchHeld,
  switchClaudeBackend,
} from "./claudeSdk/switchBackend.js";
import type { SdkLaunchSpec } from "./claudeSdk/options.js";
import { deliveryEchoLedger } from "./deliveryEchoLedger.js";
import { handoffParentSessionId, linkPlanHandoffChild } from "./planHandoff.js";
import { pendingMessageOutcome } from "./pending-message-outcome.js";
import {
  localAgentClient,
  type AgentClientId,
  type AgentPaneReadiness,
  type PaneTerminalModes,
} from "@codecast/agent-clients/agentClients";
import { RESUME_BURST_SPACING_MS } from "@codecast/usage/usageLimits";
import {
  SNIPPET_CATALOG,
  type DeviceSnippetSettings,
} from "@codecast/snippets/snippets";
import {
  STABLE_ENV_CONVERSATION_ID,
  type StableLaunchPrefs,
} from "@codecast/snippets/stableContext";

import { type ResourceProcess } from "@codecast/machines/systemResources";
import { isHomeDirectoryPath } from "@codecast/machines/machineSwitch";
import { type AgentDefinitionSpec } from "@codecast/agents/agentDefinitions";

import {
  CLOUD_SESSION_SOURCES,
  cloudSessionSyncOn,
} from "@codecast/agent-clients/cloudSessionSync";
import { machineSettingValues } from "@codecast/agent-clients/harnessHooks";

import {
  ACTIVE_AGENT_STATUSES,
  DECLARED_VERDICT_STATUSES,
  MID_TURN_AGENT_STATUSES,
  SETTLE_VERDICT_STATUSES,
} from "@codecast/sessions/agentStatus";
import {
  authorizesTeardown,
  confineToOwningDevice,
  verdictFromProbe,
} from "@codecast/sessions/liveness";

import { isClosedSession } from "@codecast/inbox/closedSession";
import { downloadAttachedFile } from "./attachedFileDownload.js";
import { mapLimit } from "@codecast/async";
import { INGEST_CLIENTS } from "./workers/ingestTypes.js";
import {
  ingestMessageTitle,
  retryOnIngestCapacity,
} from "./workers/ingest-client.js";
import { selfExecInfo } from "./selfExec.js";
import {
  readCodexSessionMetaHeadAsync,
  readIngestWindow,
} from "./transcriptWindow.js";
export {
  sessionMetaHeadCut,
  readCodexSessionMetaHeadAsync,
} from "./transcriptWindow.js";
export {
  readCompleteLines,
  readCompleteLinesSync,
  cursorPassBoundary,
  type PassBoundary,
  type ReadWindowOpts,
} from "./transcriptWindow.js";
import { registerAppServerSpawnTracking } from "./tmuxSpawns.js";
import { countTrackedFleet } from "./fleetCounts.js";
import type {
  HeartbeatFlushHost,
  HeartbeatLogEntry,
  HeartbeatSessionPayload,
} from "@codecast/edge-supervisor";
import { createEdgeMachineCoordinator } from "./heartbeat-flush.js";
import { brakeSampleOf } from "./host-memory-brake.js";
import {
  FencedStartGate,
  hostLiveRuns,
} from "./execution/fenced-start-gate.js";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { randomUUID, createHash } from "node:crypto";
import * as http from "http";
import { Database } from "bun:sqlite";
import {
  execFileSync,
  exec,
  execFile,
  execFileAsync as _execFileAsync,
  refuseKeychainCallsWhileLocked,
  spawn,
  spawnSync,
} from "./proc.js";
import { setSlowSyncSink, timeSyncFs } from "./slowSync.js";
import { raiseThreadToInteractiveQos } from "./threadQos.js";

import { poolFile } from "./sim/pool.js";
import {
  MAX_CODEX_RECOVERY_ATTEMPTS,
  applyPolicyInPlace,
  codexResumeParams,
  buildPersistedCodexThread,
  codexApprovalSettings,
  normalizePersistedCodexThread,
  persistedCodexTurnStart,
  persistedPolicyFor,
  recoverCodexTurn,
  registerPolicyPersistenceHandlers,
  settledCodexRecord,
  type AppServerThreadEntry,
  type PersistedCodexThread,
} from "./codexTurnRecovery.js";
import {
  parseProcessTable,
  descendantRows,
  findOtherDaemonRows,
  isAgentCommand,
  killProcessTree,
  liveTmuxServerPid,
  reapTargets,
  restoreTmuxServerSocket,
  sameProcess,
  snapshotProcessTableAsync,
  staleTmuxServerKillPlan,
  terminalOfPath,
  type ProcRow,
} from "./processTable.js";
import {
  filterSameConfigDirDaemons,
  isLocalOnlyDaemon,
  ProcessLineage,
  shouldSkipStaleTmuxSweep,
} from "./processLineage.js";
import {
  DEFAULT_HIBERNATE_IDLE_MS,
  DEFAULT_MAX_LIVE_SESSIONS,
  HIBERNATE_MAX_PER_PASS,
  HIBERNATE_RESUME_GRACE_MS,
  agentForeignDescendants,
  hibernationBlockReason,
  parkTargetsBeyondAgent,
  pruneHibernationRefusals,
  rememberHibernationRefusal,
  runHibernationSelection,
  type HibernationCandidate,
  type HibernationRetry,
} from "./hibernation.js";
import type {
  HibernationBoundary,
  HibernationPassIo,
  HibernationTarget,
} from "./hibernation-io.js";
export type { HibernationPassIo, HibernationTarget } from "./hibernation-io.js";

import {
  parseWorkflowJournal,
  snapshotIsCurrent,
  workflowHostGone,
  workflowRunLastActivity,
} from "./workflowRunLive.js";
import {
  HibernationWorkScan,
  subagentFilesAccounted,
} from "./hibernationWork.js";
import {
  governor,
  sampleLoad,
  describeLoad,
  readGovernorState,
  writeGovernorState,
  SAMPLE_INTERVAL_MS as GOVERNOR_SAMPLE_INTERVAL_MS,
} from "./loadGovernor.js";
import {
  REVIVE_CANDIDATE_STATUSES,
  REVIVE_MAX_PER_PASS,
  recentRevives,
  isStationHandOpening,
  stationHandsFirst,
  REVIVE_MESSAGE,
  lastSignOfLifeMs,
  midWorkReviveDecision,
  priorRevives,
  recordRevive,
  unrecordRevive,
  reviveClientId,
  statusFileExpired,
} from "./midWorkRevive.js";
import {
  TurnClaimLedger,
  TurnClaimRecovery,
  awaitingResume,
  claimTransition,
  type ClaimFacts,
  type TurnClaim,
} from "./turnClaims.js";
import {
  daemonSupportedOnPlatform,
  WINDOWS_DAEMON_UNSUPPORTED_MESSAGE,
  wslDistroName,
} from "./windowsSupport.js";
import { RecursiveWatcher } from "./recursiveWatcher.js";
import { SessionWatcher, type SessionEvent } from "./sessionWatcher.js";
import { claudeProjectsDirs } from "./claudeConfigDirs.js";
import {
  walkFiles,
  listFilesByMtime,
  type WalkFile,
  type WalkOptions,
} from "./fsWalk.js";
import {
  ensureModelInventoryFresh,
  pendingModelInventoryPayload,
  markModelInventorySent,
} from "./modelInventory.js";
import { reconcileClaudeSettingsModel } from "./claudeDefaultModel.js";
import {
  formatHarnessChange,
  harnessCauseEnv,
  markHarnessChangesSent,
  unsentHarnessChanges,
  withHarnessCause,
  type HarnessChange,
} from "./harness.js";
import {
  ensureCapabilityInventoryFresh,
  pendingCapabilityPayload,
  markCapabilityPayloadSent,
  pendingCapabilityContents,
  markCapabilityContentsSent,
  startCapabilitySourceWatcher,
  recordConvergenceSignals,
} from "./capabilities/heartbeat.js";
import { reconcileFromHeartbeat } from "./capabilities/reconcile.js";
import {
  deviceId,
  deviceLabel,
  isRemoteDevice,
  recordRemoteLaunch,
  stableHostnameAsync,
} from "./remote/device.js";
import {
  UNSAFE_PATH_RE,
  missingResumeFolderError,
  noLocalCheckoutBannerActionable,
  noLocalCheckoutError,
  type ConversationProjectInfo,
} from "./resumePlacement.js";
import {
  closeDeadRunPanes,
  liveRunnerPid,
  paneReplaceable,
  restartsForNewerFlow,
  runPaneLaunchLine,
  runPaneName,
} from "./workflow/runResume.js";
import { liveRunIdsOf, type LiveRunsOnDevice } from "./workflow/liveRuns.js";
import {
  accountSwitchRestartReason,
  previousAccountToClaim,
  readDeviceAccountStamp,
  readDeviceAccountBearer,
  writeDeviceAccountStamp,
  deviceClaimSettled,
  DEVICE_CLAIM_PROOF_RETRY_MS,
  type DeviceClaimResult,
} from "./deviceAccount.js";
import { readInputIdleMs } from "./inputIdle.js";
import { folderFetchGate } from "./folderFetchGate.js";
import { checkoutOfMoveClone, shq } from "./remote/session-move.js";
import {
  AGENT_AUTH_WATCH_FILES,
  agentAuthWatchDirs,
  laptopHome,
} from "./remote/agentAuth.js";
import { readHosts } from "./browser/cloudHost.js";
import {
  AGENT_BRIDGE_TICK_MS,
  HOST_AGENT_SOCK,
  hostAgentSocket,
} from "./cloud/agentBridge.js";

import { REACH_TICK_MS } from "./cloud/reach.js";
import { worktreeEnv } from "./worktreeEnv.js";
import { hasActiveCloudWork } from "./cloud/activity.js";
import { startMirrorProcess } from "./cloud/mirror/process.js";
import {
  releaseSessionMadeWorktrees,
  releaseSessionWorktree,
  runTreesInUseVia,
} from "./worktreeGc.js";
import { repoRootFor } from "./gitPlane.js";
import { answerLocalRead, type LocalReadRequest } from "./repoMirror.js";
import { deviceGitPubkey } from "./gitIdentity.js";
import {
  hasLiveClaudeOnActiveCredential,
  liveClaudeProfiles,
  liveClaudeSessions,
  markClaudeSessionEnded,
  markClaudeSessionLive,
  onLiveClaudeDrained,
  reconcileLiveClaudeSessions,
  seedLiveClaudeSessions,
  setActiveProfileResolver,
  unstampedClaudeHolders,
  type LiveClaudeSession,
} from "./ccLiveGate.js";
import {
  launchAccountPrefix,
  adoptPushedCredential,
  FLEET_GATE_ACCOUNT,
  fleetStoreLaunches,
  maintainFleetStore,
  getAccountsHeartbeatPayloadAsync,
  autoSaveActiveProfile,
  migrateLegacyProfileNames,
  verifyActiveIdentity,
  readOauthAccount,
  activeProfileName,
  ingestStatusLineUsage,
} from "./ccAccounts.js";
import {
  STATUSLINE_HOOK_PATH,
  STATUSLINE_STAMP_DIR,
} from "./statuslineHook.js";
import { bindConvexConnectionState } from "./convexConnectionState.js";
import {
  CursorWatcher,
  type CursorSessionEvent,
  cursorWatcherDecision,
  probeCursorAccess,
  defaultCursorPath,
} from "./cursorWatcher.js";
import { disclaimArgv, disclaimPrefix } from "./disclaim-prefix.js";
import { resolveCastInvocation } from "./castInvocation.js";

import {
  CursorTranscriptWatcher,
  cursorTranscriptSessionId,
  isCursorTranscriptPath,
  type CursorTranscriptEvent,
} from "./cursorTranscriptWatcher.js";
import { isAppServerManagedCodexSessionHead } from "./codexWatcher.js";
import {
  activeCodexProfileName,
  autoSaveActiveCodexProfile,
  getCodexAccountsHeartbeatPayload,
  migrateLegacyCodexProfileNames,
  refreshCodexUsageSnapshots,
} from "./codexAccounts.js";

import {
  codexPaneListFormat,
  markCodexPaneEnded,
  markCodexPaneLive,
  parseCodexPaneRows,
  reconcileCodexPanes,
  seedCodexPanes,
  staleCodexPanes,
} from "./codexPaneRegistry.js";
import {
  TranscriptDirWatcher,
  transcriptDirWatcherConfig,
  type TranscriptDirEvent,
  type DirEventWatcher,
} from "./transcriptDirWatcher.js";
import { OpencodeStorageWatcher, opencodeDbPath } from "./opencodeStorage.js";
import {
  buildDaemonLauncherScript,
  buildDaemonPlistXml,
  buildWatchdogShellScript,
  daemonPlistNeedsUpgrade,
  daemonPlistRunsLegacyCommand,
  daemonLauncherMatchesCommand,
  daemonTickStale,
  watchdogKillVerdict,
  DAEMON_HEARTBEAT_STALE_MS,
  DAEMON_LAUNCHER_FILENAME,
  EXIT_DO_NOT_RESTART,
  extractPlistProgramArguments,
  shellEscapeForSh,
  watchdogHeartbeatStale,
  WATCHDOG_HEARTBEAT_FILENAME,
  WATCHDOG_PASS_STAMP_FILENAME,
  WATCHDOG_LOG_FILENAME,
} from "./supervision.js";
import {
  clearDaemonExitStamp,
  consumeHangMarker,
  peekHangMarker,
  readWedgedPassStamp,
  writeWedgedPassStamp,
  clearWedgedPassStamp,
  writeWatchdogKillMarker,
  createHangRecorder,
  noRestartReason,
  writeDaemonExitStamp,
  writeHangMarker,
} from "./daemonMarkers.js";
import { agentSpawnPath } from "./agentSpawnPath.js";
import { extractCwd, extractSummaryTitle, parseSessionFile } from "./parser.js";
import { repairLeakedHeadlessCodexRuns } from "./headlessRuns.js";
import {
  CodexAppServer,
  threadItemsToMessages,
  type SandboxPolicy,
  type ThreadItem,
} from "./codex-app-server.js";
import { CodexRecoveryQueue } from "./codexRecoveryQueue.js";
import {
  planSessionTeardown,
  shortId,
  argvSessionId,
  judgeProcessIdentity,
  type ProcessOwnership,
} from "./sessionProcessMatcher.js";
import { getPosition } from "./positionTracker.js";
import { TokenDecryptError } from "./tokenEncryption.js";
import { bearerFromStored, secretFromStored } from "./bearerToken.js";
import {
  refreshKnownVault,
  startKnownValueRedaction,
  trackKnownValueCwd,
} from "./known-value-redaction.js";
import {
  VAULT_REFRESH_PATH,
  vaultRedactionSource,
} from "./secrets/redaction-source.js";
import { CLOUD_ENV_VAR, LAUNCH_TOKEN_VAR, scrubAgentEnv } from "./agentEnv.js";
import { handStartedAt, launchTokenLedger } from "./launchToken.js";
export { AGENT_ENV_SCRUB, AGENT_SCRUBBED_ENV_VARS } from "./agentEnv.js";
import { getMachineKey } from "./machine-key.js";
import { DAEMON_BUILD_ID } from "./daemonBuildId.js";
import {
  decideSourceRestart,
  type SourceRestartState,
} from "./sourceRestart.js";
import { sweepHostDisk } from "./hostDiskSweep.js";
import { diskFullHold, freeDiskShare } from "./diskFull.js";
import { createWorktreeLegacy, type WorktreeResult } from "./worktreeLegacy.js";
import {
  BUILD_ID_RE,
  BUILD_ID_VALUE_RE,
  daemonBuildUnchanged,
} from "./daemonBuildGate.js";

import {
  getSyncRecord,
  findUnsyncedFilesAsync,
  type SyncRecord,
} from "./syncLedger.js";
import { ensureGrokFolderTrusted } from "./grokFolderTrust.js";
import { SyncService, type ConversationLifecycle } from "./syncService.js";
import type {
  HookClaimEntry,
  SessionProcessFacade,
} from "@codecast/session-process";
import {
  ensureSessionProcessOrExit,
  startSessionProcessLifecycle,
} from "./session-process-lifecycle.js";
import type { TranscriptWatcherHandoffHost } from "@codecast/transcript-ingest";
import { startTranscriptUplink } from "@codecast/transcript-ingest/write";
import {
  closeSharedSupervisorBus,
  loadSupervisor,
  sharedSupervisorBus,
} from "./supervisor-bus.js";
import { startTranscriptIngestLifecycle } from "./transcript-ingest-lifecycle.js";
import type { DaemonBootParts } from "./daemon-boot-parts.js";
import { createBootStop } from "./daemon-boot-stop.js";
import { redactSecrets, maskToken } from "./redact.js";
import { SECRET_PAYLOAD_MAX } from "@codecast/secrets/secrets";
import { localTailnetAsync, selfTailnet } from "./cloud/tailnet.js";
import { RUN_TIMEOUT_MS } from "@codecast/decisions/commandRun";
import { personEnv } from "./sessionIdentity.js";
import {
  flushRetryQueueForShutdown,
  type RetryQueue,
} from "@codecast/transcript-ingest/retry-queue";
import { isSessionRefusal } from "./session-refusal.js";
import { isPidAlive } from "./pidAlive.js";
import { cursorDbOpenPath } from "./cursorDbPath.js";
import { DAEMON_STOP_SIGKILL_MS, SHUTDOWN_FLUSH_MS } from "./shutdownBudget.js";
import { type InvalidateSyncOptions } from "./invalidateSync.js";
import { isOutsideGitRepo } from "./gitRepoProbe.js";
import {
  getVersion,
  performUpdate,
  ensureCastAlias,
  checkForUpdates,
  isDevMode,
  installChannel,
} from "./update.js";
import { isManagedInstall } from "./managedInstall.js";
import {
  readInventoryAsync,
  toInvocableList,
} from "./capabilities/inventory.js";
import {
  isTranscriptFileInSyncScope,
  performReconciliation,
  repairDiscrepancies,
} from "./reconciliation.js";
import {
  isProjectAllowedToSync,
  TEST_SCRATCH_DIRNAME,
  isTestArtifactPath,
  markLaunched,
  transcriptScopeRefusal,
  wasLaunched,
  watchDirFilter,
  watchFilter,
} from "./syncScope.js";
import { folderOnThisMachine } from "@codecast/team/folderLists";
import { parseOrphanProcessIdentity } from "./orphanProcessIdentity.js";
import { TaskScheduler } from "./taskScheduler.js";
import {
  hasTmux,
  isTmuxSessionMissingError,
  joinText,
  listCodecastPanesAsync,
  runTmux,
  runTmuxSync,
  tmuxRunAsync,
} from "./tmux.js";
import {
  hasSessionServer,
  listEveryServer,
  sessionSocketName,
  socketOfTmuxEnv,
  withTmuxSession,
} from "./tmuxRoute.js";
import {
  HERD_SESSION,
  herdrSocketPath,
  herdrSocketPaths,
  openHerdrTab,
} from "./herdr.js";
import {
  HERD_TAKE_PATH,
  abortableWait,
  closeHerdrPane,
  pollUntilUp,
  serveHerdTake,
  swapHeld,
  takeBusy,
  type HerdTakeDeps,
} from "./herdTake.js";
import { herdViewerAlive } from "./herdViewer.js";
import {
  HerdTitles,
  herdMembers,
  serverTitles,
  syncHerdStatus,
} from "./herdMirror.js";
import {
  configureDaemonWorkers,
  closeDaemonWorkers,
  exitDaemonWorkersSync,
  observeDaemonWorkers,
  refreshWorkerRedaction,
  daemonWorkerHealth,
  daemonWorkersEnabled,
} from "./workers/bridge.js";
import { collectScan } from "./workers/scanClient.js";
import { ScanCancelled, yieldScanBatch } from "./scanBatch.js";

import type { ScanJob } from "./workers/scanTypes.js";
import { SUSPEND_GAP_MIN_MS, sawSuspend } from "./suspendClock.js";
export {
  SUSPEND_GAP_MIN_MS,
  clocksDisagree,
  sawSuspend,
} from "./suspendClock.js";
import { tmuxLiteralArg } from "./tmuxPaste.js";
import {
  attachTerminalServer,
  authorizeLocalRequest,
  handleTerminalHttp,
  type TerminalServerOptions,
} from "./terminal/terminalServer.js";
import {
  hookPortFile,
  listenOnSavedPort,
  loadOrCreateIdentity,
  type LoopbackIdentity,
} from "./loopbackIdentity.js";
import {
  hookBearerToken,
  hookTokenMatches,
  loadOrCreateHookToken,
} from "./hookIdentity.js";
import {
  admitHookRequest,
  createLegacyHookGrace,
  type HookAdmission,
} from "./hookAdmission.js";
import {
  INTERRUPT_SETTLE_MS,
  classifyInputBytes,
  createKeystrokeInference,
  parseAskInputSidecar,
  readAskInputSidecar,
  singleSelectOptionCount,
  type InputIntent,
} from "./keystrokeInference.js";
import { HookStatusGate } from "./hookStatusGate.js";
import {
  SPOOL_EXT,
  appendStatusSpool,
  drainAllStatusSpools,
  drainStatusSpool,
  isSpoolableStatus,
  sweepStatusSpools,
  isSafeStatusSessionId,
} from "./statusSpool.js";
import {
  startTerminalMaintenance,
  TMUX_SIZE_ARGS,
} from "./terminal/daemon-bridge.js";
import { startDaemonTerminalTyping } from "./terminal/daemon-terminal-typing.js";
import { attachWatchServer } from "./browser/watchServer.js";

import { handleBrowserFocusHttp } from "./browser/focusHttp.js";
import { handleNotificationHttp } from "./notificationDelivery.js";
import { handleFsBrowseHttp } from "./fs/browseHttp.js";
import { handleMemoryHttp } from "./memory/memoryServer.js";
import { handleEvalsHttp, stopEvalsBridge } from "./evals/evalsServer.js";
import { startFocusSentinel } from "./browser/focusSentinel.js";
import {
  attachVaultServer,
  handleVaultHttp,
  vaultWatchHub,
  type VaultServerOptions,
} from "./vault/vaultServer.js";
import { VaultMirror, httpMirrorTransport } from "./vault/vaultMirror.js";
import { enumerateLocalRootsAsync, MAX_PROJECT_ROOTS } from "./projectRoots.js";
import {
  buildStableContext,
  recordStableContext,
  warmStableCaches,
  STABLE_WARM_EVERY_MS,
  type BuildStableContextOptions,
  type BuiltStableContext,
} from "./stableContext.js";
import { atomicWriteFile } from "./atomicWrite.js";
import { writeStoredConfig } from "./config/storedConfig.js";
import { fenceAdmits, fenceTargetOf, type FenceKind } from "./configFence.js";
import {
  AwakeIdleClock,
  captureProcessSnapshot,
  collectSessionResources,
  decodeAwakeIdleSnapshot,
  formatResourcesLog,
  restorableAwakeIdle,
  nextAwakeIdleMs,
  shouldReportMetrics,
  stableAgentStartedAt,
  type ReportedMetrics,
  type SessionResources,
} from "./resourceMonitor.js";
import {
  collectMachineResources,
  processesStartedOutside,
  readHostPressure,
} from "./systemResources.js";
import {
  setBackgroundSessions,
  setGovernorBackground,
  isDeliveryHeld,
} from "./backgroundPriority.js";
import {
  BOOT_LOAD_RATIO_CAUTIOUS,
  bootPacingAfter,
  planBootPacing,
  type BootPacingPlan,
  type BootPacingTier,
} from "./bootPacing.js";
import {
  tmuxEnvNamesSession,
  tmuxSessionEnvUpdates,
  withoutSessionIds,
} from "./processEnv.js";
import {
  resumeEffortFlagFromFile,
  resumeModelFlagFromFile,
} from "./resumeCommand.js";
import {
  GLYPHLESS_PROMPT_CLIENTS,
  GROK_TRUST_PANE_CAPTURE_LINES,
  classifyGlyphlessClientPaneState,
  classifyLivePaneFor,
  classifyTmuxLiveState,
  glyphlessPromptPattern,
  isAgentLoginScreen,
  isCodexTrustDialog,
  isCodexUpdateDialog,
  isCursorTrustDialog,
  isGrokTrustDialog,
  isResumeCwdPicker,
  type TmuxLiveState,
} from "./tmuxPaneState.js";
import { type ExportResult } from "./jsonlGenerator.js";
import {
  CLAUDE_UUID_RE,
  isManagedTmuxName,
  isCodecastCreatedTmuxName,
  isValidResumeSessionId,
  resumeShortId,
  resumeTmuxName,
  upgradedLegacyResumeTmuxName,
} from "./resumeCommand.js";
import { ClaudeCloudWatcher } from "./claudeCloud.js";
import {
  CloudAgentRegistry,
  cloudAgentAdapters,
  logTag as cloudAgentLogTag,
  readMetaJson,
  type CloudAgentGit,
} from "./cloudAgents/index.js";
import { CLOUD_MIRROR_LOCAL_GIT_FIELDS } from "./cloudAgents/poll.js";
import {
  resolveLocalProjectPath,
  resolveLocalRepoPath,
  resolveResumeCwd,
  pickProjectPath,
  claudeProjectDirName,
  chooseSessionTranscript,
} from "./projectPathResolver.js";
import {
  buildLaunchArgs,
  getConfiguredAgentArgs,
  getDefaultParamFlags,
  getPermissionFlags,
  claudePermissionFlagsFor,
  assertApprovalLaunchFlags,
  launchBinary,
  terminalLaunchArgs,
  approvalToolFence,
} from "./launchCommand.js";
import type { CloudSessionSource } from "@codecast/agent-clients/cloudSessionSync";
import type { MachineSettingValues } from "@codecast/agent-clients/harnessHooks";
import type { AgentStatus } from "@codecast/sessions/agentStatus";
import type { LivenessVerdict } from "@codecast/sessions/liveness";
import type { OpenTaskReport } from "@codecast/sessions/openTasks";
import type { HeartbeatTeamPolicy } from "@codecast/policy/managedPolicy";
import { planGatedSnippets } from "./gatedSnippets";

import { supervisedBySystemdUnit } from "./systemdDaemonUnit.js";
import { teamHostHeartbeat } from "./hosts/teamMarker.js";
import {
  type Config,
  getAgentArgs,
  isCloudMirrorEnabled,
  resolveSiteUrl,
} from "./config/types.js";
import {
  applyManagedPolicy,
  effectivePolicy,
  policySnippetAvailability,
  writeEffectivePolicyFile,
} from "./config/managedPolicy.js";
import {
  type createCodexOwnedPilot,
  forgetProcessExecutionConversation,
  processExecutionHasWorkInFlight,
  processExecutionOwnedChildren,
  stopProcessExecutionForUpgrade,
} from "./execution/index.js";
import { startFencedExecutionRuntime } from "./execution/drivers/start-fenced-runtime.js";
import { providerKeySourcePrefix } from "./providerKeyLaunch.js";
import { readProviderKeyStore } from "./providerKeyStore.js";

import {
  getProviderKeyPublicKey,
  type ProviderKeyVerifier,
} from "./providerKeyCrypto.js";
import type { LoopFreezeSummary } from "./loopFreezeState.js";
import { defaultConfigDir } from "./config/configDir.js";
import { readTitleCache, type TitleCache } from "./titleCache.js";
import { findTmuxSessionsById } from "./tmuxSessionLookup.js";
import {
  LAUNCH_SCRIPTS_DIRNAME,
  extractTmuxLiveRegion,
  jsonlTailEndsWithLimitBanner,
  sessionHasPendingAskUserQuestion,
  interactivePromptMessageUuid,
  sessionPromptAnchor,
  sessionJsonlHasAssistantProse,
  resolveInteractiveQuestions,
  planResumeCwdPickerKeys,
  paneReconcileTarget,
  paneContentAfterLaunchEcho,
  jsonlTailApiError,
} from "./pane-transcript-probes.js";
import {
  panePresenceFromProcesses,
  isTrustAffirmativeRow,
  planHighlightStep,
} from "./pane-input-guard.js";
import {
  log,
  logError,
  logConvexFailure,
  remoteLogQueue,
  persistLogQueue,
  logWarn,
  enqueueRemoteLog,
  logDelivery,
  lastLogLine,
  LOG_FILE,
  flushLogBuffer,
  loadPersistedLogQueue,
} from "./daemon-log.js";
import {
  findSessionJsonlPath,
  sessionFileIndexReady,
  sessionFileIndexHome,
  sessionFileIndexGeneration,
  codexRolloutIndex,
  sessionFileIndex,
  ensureSessionFileIndex,
  findSessionFile,
  freshSessionObservation,
  learnSessionFile,
  workflowAgentTranscriptPathFor,
  primeSessionFileIndexAtBoot,
  resetSessionFileIndex,
  refreshRecentSessionFile,
} from "./session-file-index.js";
import {
  runCloudAgentLogin,
  ensureProfileStores,
  startLoginFlow,
  submitLoginCode,
  bindClaudeAccountFlows,
} from "./claude-sign-in.js";
import {
  turnStartedAt,
  readFileTailAsync,
  resolveTurnEndStatus,
  readFileTailSync,
  type TranscriptTurnState,
  classifyTranscriptTailFor,
  transcriptTailLastRealTimestamp,
  transcriptTailLastRealRole,
  permissionBlockedRecoveryTarget,
  reconciledStatus,
  declaredSettleVerdict,
  reconciledStatusWithTasks,
  transcriptTailEndsInterrupted,
  classifyTranscriptTail,
  DAEMON_BOOTED_AT,
  classifyBypassBlock,
} from "./transcript-turn-status.js";
import {
  pendingOpenTaskReports,
  primeOpenTaskScan,
  SCAN_CHUNK_BYTES,
  verifiedOpenTasks,
  toOpenTaskReports,
  processSnapshot,
  openBackgroundTasks,
  ensureProcessSnapshotFresh,
  bindAgentProcessLookup,
} from "./open-task-verification.js";
import {
  hostReadinessNext,
  reaches,
  maintainAgentBridges,
  maintainReach,
  hostReports,
  HOST_REPORT_INTERVAL_MS,
  liveSyncJobs,
  bindRemoteHostLinks,
} from "./remote-host-links.js";
import {
  wakeCloudDevice,
  REMOTE_CRED_CHANGE_TICK_MS,
  pushCredentialToRemoteHosts,
  REMOTE_CRED_REFRESH_INTERVAL_MS,
  pushProviderKeysToRemoteHosts,
  pushAgentAuthToRemoteHosts,
} from "./remote-credential-push.js";
import {
  maintainActiveCcToken,
  CC_TOKEN_MAINT_INTERVAL_MS,
  CC_FLEET_TICK_MS,
  FLEET_REREAD_WAIT_MS,
  MINT_FLOW_TMUX,
  mintFlow,
  mintUrlPath,
  startMintFlow,
} from "./claude-token-upkeep.js";

// A file a person changed in the web's config editor. It goes in the change
// history like any codecast write, so the history covers every change made
// through codecast, not only the automatic ones.
const EDITED_IN_CODECAST = { why: "edited in codecast", automatic: false };
// Written when a person's Update button (force_update) replaced the binary;
// read once by the next boot, so its refresh is attributed to that request.
// A function, not a constant: this sits above CONFIG_DIR's declaration.
const updateRequestedFile = () => path.join(CONFIG_DIR, "update-requested");
function consumeUpdateRequested(): boolean {
  try {
    const at = Number(fs.readFileSync(updateRequestedFile(), "utf-8"));
    fs.unlinkSync(updateRequestedFile());
    return Number.isFinite(at) && Date.now() - at < 60 * 60 * 1000;
  } catch {
    return false;
  }
}
const ENRICHED_PATH = [
  process.env.PATH,
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
]
  .filter(Boolean)
  .join(":");
const EXEC_TIMEOUT_MS = 10_000;
// Hold references to spawned children so they can't be GC'd before exit/reaping
const _activeChildren = new Set<ReturnType<typeof exec>>();
const execAsync = (
  cmd: string,
  opts?: any,
): Promise<{ stdout: string; stderr: string }> => {
  return new Promise((resolve, reject) => {
    const child = exec(
      cmd,
      {
        encoding: "utf8",
        timeout: EXEC_TIMEOUT_MS,
        ...opts,
        env: { ...process.env, PATH: ENRICHED_PATH, ...(opts?.env || {}) },
      },
      (err, stdout, stderr) => {
        _activeChildren.delete(child);
        if (err) return reject(err);
        resolve({ stdout: String(stdout), stderr: String(stderr) });
      },
    );
    _activeChildren.add(child);
  });
};
// Drop inherited Claude session markers before SAFE_ENV is captured (see agentEnv.ts).
scrubAgentEnv(process.env);
const SAFE_ENV = { ...process.env, PATH: ENRICHED_PATH };
// Sessions the daemon creates are its own, never the work of the agent whose
// shell happened to start the daemon: tmux copies session ids from the
// creating client (ensureTmuxCarriesSessionIds), so the daemon sends none.
const TMUX_ENV = withoutSessionIds(SAFE_ENV);
// tmux clients can wedge in a busy loop when their server dies mid-protocol,
// and a wedged client ignores SIGTERM — leaving 100%-CPU zombies that survive
// Node's exec timeout. Default to SIGKILL so a timeout actually reaps the process.
function tmuxExecSync(
  args: string[],
  opts?: {
    timeout?: number;
    killSignal?: string;
    env?: Record<string, string | undefined>;
  },
): string {
  const exec = (argv: string[]) =>
    execFileSync("tmux", argv, {
      timeout: opts?.timeout ?? EXEC_TIMEOUT_MS,
      killSignal: (opts?.killSignal ?? "SIGKILL") as any,
      encoding: "utf-8",
      env: { ...TMUX_ENV, ...opts?.env },
    }).toString();
  return runTmuxSync(args, { ...TMUX_ENV, ...opts?.env }, exec, joinText);
}

/**
 * Type a launch command into a fresh pane's shell and press Enter. A shell
 * still starting keeps typed input in the terminal's line buffer, which holds
 * 1024 bytes on macOS: a longer launch line lost its tail and its Enter, and
 * the agent never started (a zsh login on the Mac host, 2026-10-05). So a long
 * command goes into a private script the shell sources, and only that short
 * line is typed. The script removes itself first; the shell keeps it open.
 */
async function typeIntoPane(target: string, command: string): Promise<void> {
  await tmuxExec([
    "send-keys",
    "-t",
    target,
    "-l",
    tmuxLiteralArg(typedLaunchLine(command)),
  ]);
  await tmuxExec(["send-keys", "-t", target, "Enter"]);
}
/** The line to type into a starting shell for `command`: the command itself when short, else a `. script` line (see typeIntoPane). Any terminal's line buffer is as small as a tmux pane's. */
export function typedLaunchLine(command: string): string {
  if (Buffer.byteLength(command) <= PANE_TYPED_LINE_MAX) return command;
  const dir = path.join(CONFIG_DIR, LAUNCH_SCRIPTS_DIRNAME);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${randomUUID()}.sh`);
  fs.writeFileSync(file, `rm -f ${shq(file)}\n${command}\n`, { mode: 0o600 });
  return `. ${shq(file)}`;
}
const PANE_TYPED_LINE_MAX = 512;

async function tmuxExec(
  args: string[],
  opts?: {
    timeout?: number;
    killSignal?: string;
    env?: Record<string, string | undefined>;
  },
): Promise<{ stdout: string; stderr: string }> {
  const exec = (argv: string[]) =>
    _execFileAsync("tmux", argv, {
      timeout: opts?.timeout ?? EXEC_TIMEOUT_MS,
      killSignal: (opts?.killSignal ?? "SIGKILL") as any,
      env: { ...TMUX_ENV, ...opts?.env },
    });
  return runTmux(args, { ...TMUX_ENV, ...opts?.env }, exec, joinExecResults);
}
const joinExecResults = (
  results: unknown[],
): { stdout: string; stderr: string } => ({
  stdout: joinText(results),
  stderr: "",
});

// Each tmux server learns once to copy the session id from the client that
// creates a session, so work an agent starts in a pane is attributed to it.
let tmuxEnvServerPid: number | undefined;
/** The local halves of mods on this machine, once the sandboxed runtime has started (mods/ext-host-runtime.ts). */
let localMods: { wakeCalls: () => void } | null = null;
async function ensureTmuxCarriesSessionIds(): Promise<void> {
  let pid: number;
  try {
    pid = Number(
      (
        await tmuxExec(["display-message", "-p", "#{pid}"], { timeout: 3000 })
      ).stdout.trim(),
    );
  } catch {
    return; // no server running
  }
  if (!pid || pid === tmuxEnvServerPid) return;
  try {
    const updates = tmuxSessionEnvUpdates(
      (
        await tmuxExec(["show-options", "-gv", "update-environment"], {
          timeout: 3000,
        })
      ).stdout,
    );
    for (const args of updates) await tmuxExec(args, { timeout: 3000 });
    if (updates.length)
      log(
        `[RESOURCES] tmux server ${pid}: update-environment now copies ${updates.map((a) => a[3]).join(" ")}, so work an agent starts in a tmux session is attributed to it`,
      );
    tmuxEnvServerPid = pid;
  } catch (err) {
    log(
      `[RESOURCES] could not set tmux update-environment: ${String(err)}`,
      "debug",
    );
  }
}

async function getTmuxSessionOption(
  sessionName: string,
  optionName: string,
): Promise<string | null> {
  try {
    const { stdout } = await tmuxExec([
      "show-options",
      "-qv",
      "-t",
      sessionName,
      optionName,
    ]);
    const value = stdout.trim();
    return value || null;
  } catch {
    return null;
  }
}

async function setTmuxSessionOption(
  sessionName: string,
  optionName: string,
  value: string,
): Promise<void> {
  await tmuxExec(["set-option", "-q", "-t", sessionName, optionName, value]);
}

export function isTmuxSessionMetadataMatch(
  storedSessionId: string | null | undefined,
  sessionId: string,
): boolean {
  return typeof storedSessionId === "string" && storedSessionId === sessionId;
}

// Map a (possibly foreign) recorded path to a local checkout by convention.
// Pure resolution lives in resolveLocalRepoPath (projectPathResolver) so it's
// unit-testable; this wires in the daemon's config/learned maps, $HOME, logging,
// and the learn-on-hit side effect. The pure resolver walks ancestors of the
// path so a SUBDIR recorded on another machine
// (/Users/m1/work/codecast/apps/cli) resolves via its repo ancestor
// ("codecast") even though the leaf ("cli") names no repo — see
// resolveLocalRepoPath for the rationale.
function resolveLocalRepo(remotePath: string): string | null {
  const resolved = resolveLocalRepoPath({
    remotePath,
    home: process.env.HOME || "/tmp",
    userMap: readConfig()?.project_mappings ?? null,
    learnedMap: readProjectMap(),
    onLearn: (name, localDir) => recordProjectMapping(name, localDir),
  });
  if (resolved && resolved !== remotePath) {
    log(`Resolved remote CWD ${remotePath} -> ${resolved}`);
  }
  return resolved;
}

// The local checkout of a GitHub repo, or null: resolveLocalRepo by name,
// accepted only when the checkout's own config names the same owner/name, so
// two unrelated repos that share a name never merge.
async function resolveLocalRepoFor(repo: {
  owner: string;
  name: string;
}): Promise<string | null> {
  const dir = resolveLocalRepo(`/home/${repo.name}`);
  if (!dir) return null;
  const gitConfig = await fs.promises
    .readFile(path.join(dir, ".git", "config"), "utf-8")
    .catch(() => "");
  return gitConfig
    .toLowerCase()
    .includes(`${repo.owner}/${repo.name}`.toLowerCase())
    ? dir
    : null;
}

// Resolve the cwd a resume/reconstitute must run in, or null to REFUSE. Wires the
// daemon's resolveLocalRepo + (when a conversation is known) a git-remote remap
// through the sync service. Mirrors the start_session contract so a resume that
// lands on a machine without the checkout never silently runs in $HOME (which
// mislabels the project as the home dir — see resolveResumeCwd).
async function resolveResumeCwdOrRefuse(opts: {
  recordedCwd?: string;
  cwdOverride?: string;
  conversationId?: string;
  /** The conversation's recorded project when the caller already holds it (an
   *  export in hand): saves the project-info fetch and seeds the convention
   *  resolver with the repo root. */
  projectInfo?: ConversationProjectInfo | null;
}): Promise<string | null> {
  const conversationId = opts.conversationId;
  const svc = syncServiceRef;
  const local = await resolveResumeCwd({
    cwdOverride: opts.cwdOverride,
    recordedCwd: opts.recordedCwd,
    recordedRoot: opts.projectInfo?.git_root ?? null,
    home: process.env.HOME,
    resolveLocalRepo,
    remapViaRemote:
      svc && (opts.projectInfo || conversationId)
        ? async () => {
            const info =
              opts.projectInfo ??
              (conversationId
                ? await svc.getProjectInfo(conversationId).catch(() => null)
                : null);
            const resolved = await resolveLocalProjectPath({
              projectPath: info?.project_path ?? opts.recordedCwd ?? null,
              gitRoot: info?.git_root ?? null,
              gitRemoteUrl: info?.git_remote_url ?? null,
              findCandidates: (url) =>
                svc.findLocalCheckouts(url).catch(() => []),
            });
            return resolved?.path ?? null;
          }
        : undefined,
  });
  if (local) return local;
  const recorded = opts.cwdOverride || opts.recordedCwd;
  return conversationId && recorded
    ? fetchFolderFromPeers(conversationId, recorded)
    : null;
}

// A session this machine owns whose folder is only on another of the owner's
// machines: ask them for it (folderSync.ts) before refusing. One fetch per
// folder at a time, and a failed one is not retried for a minute, so the
// resume, repair and delivery paths that all land here share one attempt.
const folderFetches = new Map<string, Promise<string | null>>();
const FOLDER_FETCH_RETRY_MS = 60_000;
const folderFetchFailures = folderFetchGate(FOLDER_FETCH_RETRY_MS);

// The person's sync lists, as the server holds them, into this machine's
// config. Heartbeats carry them; a start refused for a folder they just
// synced reads them fresh rather than wait for the next beat.
function applyServerSyncSettings(data: {
  sync_mode?: string;
  sync_projects?: string[];
  sync_excluded?: string[];
}): void {
  const currentConfig = readConfig();
  const serverMode = data.sync_mode as "all" | "selected";
  const serverProjects: string[] = data.sync_projects ?? [];
  const serverExcluded: string[] = data.sync_excluded ?? [];
  const localMode = currentConfig?.sync_mode ?? "all";
  const localProjects = currentConfig?.sync_projects ?? [];
  const localExcluded = currentConfig?.sync_excluded ?? [];

  if (
    serverMode !== localMode ||
    JSON.stringify(serverProjects) !== JSON.stringify(localProjects) ||
    JSON.stringify(serverExcluded) !== JSON.stringify(localExcluded)
  ) {
    log(
      `Sync settings updated from server: mode=${serverMode}, projects=${serverProjects.length}, excluded=${serverExcluded.length}`,
    );
    patchConfig({
      sync_mode: serverMode,
      sync_projects: serverProjects,
      sync_excluded: serverExcluded,
    });
    if (activeConfig) {
      activeConfig.sync_mode = serverMode;
      activeConfig.sync_projects = serverProjects;
      activeConfig.sync_excluded = serverExcluded;
    }
    // A folder just chosen (or no longer excluded) already holds sessions
    // nobody touched since; the sweep uploads them now instead of at the
    // next reconciliation.
    const widened =
      (serverMode === "all" && localMode !== "all") ||
      (serverMode === "selected" &&
        serverProjects.some((p) => !localProjects.includes(p))) ||
      localExcluded.some((p) => !serverExcluded.includes(p));
    if (widened)
      void pushUnsyncedFilesHandler?.("Sync scope widened").catch(() => {});
  }
}

// Whether codecast launched the session behind this transcript, so the sync
// scope's selected-folders rule doesn't hold it back (markLaunched, syncScope.ts). A
// subagent transcript counts as its parent session's.
export function launchedTranscript(
  sessionId: string | undefined,
  filePath?: string,
): boolean {
  const cache = conversationCacheRef ?? readConversationCache();
  const ids = [sessionId];
  if (filePath) {
    const parts = filePath.split(path.sep);
    const sub = parts.lastIndexOf("subagents");
    if (sub >= 1) ids.push(parts[sub - 1]);
  }
  // A codex app-server thread knows its conversation before the cache does.
  return ids.some(
    (id) =>
      !!id &&
      wasLaunched(id, cache[id] ?? appServerThreads.get(id)?.conversationId),
  );
}

// Mapped before the transcript lands, so the watcher never mints a second
// conversation for a session id it has no record of.
function mapSessionToConversation(
  sessionId: string,
  conversationId: string,
): void {
  const cache = readConversationCache();
  cache[sessionId] = conversationId;
  saveConversationCache(cache);
  if (conversationCacheRef) conversationCacheRef[sessionId] = conversationId;
  if (wasLaunched(undefined, conversationId))
    markLaunched({ sessionId, conversationId });
}

async function fetchFolderFromPeers(
  conversationId: string,
  recorded: string,
): Promise<string | null> {
  const svc = syncServiceRef;
  const home = process.env.HOME || "";
  if (
    !svc ||
    !path.isAbsolute(recorded) ||
    isHomeDirectoryPath(recorded) ||
    recorded === "/"
  )
    return null;
  const key = `${conversationId}\0${recorded}`;
  const inFlight = folderFetches.get(key);
  if (inFlight) return inFlight;
  if (folderFetchFailures.blocked(key)) return null;
  const run = (async (): Promise<string | null> => {
    const owner = await svc
      .getConversationOwner(conversationId)
      .catch(() => null);
    if (owner && owner !== deviceId()) return null;
    const {
      localFolderFor,
      peerTransferReporter,
      refusedFolder,
      syncFolderFromPeer,
    } = await import("./folderSync.js");
    const dest = localFolderFor(recorded, home);
    const reporter = () => {
      const startedAt = Date.now();
      return peerTransferReporter(
        (p) => svc.reportPeerTransfer(conversationId, deviceId(), startedAt, p),
        { log },
      );
    };
    if (fs.existsSync(dest)) {
      if (folderFetchFailures.reason(key)) reporter().report({ phase: "done" });
      folderFetchFailures.clear(key);
      return dest;
    }
    const refused = refusedFolder(dest, home);
    if (refused) {
      folderFetchFailures.fail(key, refused);
      return null;
    }
    log(`[FOLDER] ${recorded} isn't here; asking your other machines for it`);
    const progress = reporter();
    const r = await syncFolderFromPeer(dest, {
      onProgress: progress.report,
      cancelled: progress.cancelled,
      request: (opts) =>
        svc.requestFolderExport(conversationId, deviceId(), recorded, opts),
      outcomes: (ids) => svc.folderExportOutcomes(ids),
      direct: async () => {
        const self = selfTailnet(await localTailnetAsync());
        return self ? { self: { ip: self.ip, name: self.name } } : null;
      },
      onAttempt: (a) => {
        if (!a.device_id) return;
        svc
          .recordPeerLink({
            from_device_id: a.device_id,
            to_device_id: deviceId(),
            mode: a.mode,
            ok: a.ok,
            reason: a.reason,
            bytes: a.bytes,
          })
          .catch((e) =>
            log(
              `[FOLDER] peer link not recorded: ${e instanceof Error ? e.message : String(e)}`,
            ),
          );
      },
      download: async (storageId, signal) => {
        const url = await svc.getImageUrl(storageId);
        if (!url) return null;
        const timeout = AbortSignal.timeout(5 * 60_000);
        const res = await fetch(url, {
          signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
        });
        return res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
      },
      discard: (id) => svc.discardFolderBundle(id),
      log,
    }).catch((e) => ({
      ok: false as const,
      reason: e instanceof Error ? e.message : String(e),
    }));
    if (!r.ok) {
      const reason =
        r.reason === "cancelled" ? "you cancelled the transfer" : r.reason;
      progress.report({ phase: "failed", reason });
      folderFetchFailures.fail(key, reason);
      log(`[FOLDER] couldn't fetch ${recorded}: ${reason}`);
      return null;
    }
    progress.report({ phase: "done", from: r.from, mode: r.mode });
    folderFetchFailures.clear(key);
    log(
      `[FOLDER] ${recorded} arrived from ${r.from} at ${r.path} (${r.files} files)`,
    );
    return r.path;
  })().finally(() => folderFetches.delete(key));
  folderFetches.set(key, run);
  return run;
}

function folderFetchFailure(
  conversationId: string | undefined,
  recorded: string | undefined,
): string | undefined {
  return conversationId && recorded
    ? folderFetchFailures.reason(`${conversationId}\0${recorded}`)
    : undefined;
}

// Where a transcript regenerated from Convex should say it ran — and where the
// session it feeds will run. Resolved exactly like a resume
// (resolveResumeCwdOrRefuse): the explicit override, then the recorded project
// path if it exists here, else a local checkout of the same repo by convention
// or by git remote, keeping the in-repo subpath. Never the daemon's own cwd
// (see generatedSessionCwd), never the filesystem root, and never $HOME: a
// recorded path that exists only on another machine used to fail a bare
// existence check here, and the delivery fallback then ran the session in the
// home directory of the wrong box (2026-09-22). Null means "refuse to
// regenerate": a rollout with no honest cwd is one the resume path would only
// refuse anyway, after overwriting the real file.
async function regenerationCwd(
  data: ExportResult,
  cwdOverride?: string,
): Promise<string | null> {
  const conv = data.conversation;
  return resolveResumeCwdOrRefuse({
    cwdOverride,
    recordedCwd: conv.project_path ?? undefined,
    conversationId: conv.id,
    projectInfo: conv,
  });
}

// When a resume can't be placed in a real local checkout, mirror start_session:
// stay silent if another device owns the conversation (it will run it), else
// surface "clone it first" on the conversation. Never falls back to $HOME.
async function refuseResumeNoLocalCheckout(
  sessionId: string,
  conversationId: string | undefined,
  recordedCwd: string | undefined,
): Promise<string> {
  const short = sessionId.slice(0, 8);
  // What the refused command reports as its error, so whoever sent it (a move,
  // a migration) learns the session did not resume here.
  const peerFailure = folderFetchFailure(conversationId, recordedCwd);
  const refused =
    peerFailure && recordedCwd
      ? missingResumeFolderError(recordedCwd, peerFailure)
      : `no checkout here for ${recordedCwd ?? "the session's project"}`;
  if (conversationId && syncServiceRef) {
    const owner = await syncServiceRef
      .getConversationOwner(conversationId)
      .catch(() => null);
    if (owner && owner !== deviceId()) {
      log(
        `[REMOTE] resume ${short}: no local checkout for ${recordedCwd ?? "<unknown>"}, owned by ${owner.slice(0, 8)} — staying silent`,
      );
      return refused;
    }
    const info = await syncServiceRef
      .getProjectInfo(conversationId)
      .catch(() => null);
    const remote = info?.git_remote_url ?? null;
    // Nothing to clone: a session no machine owns stays silent rather than
    // flashing a dead-end "clone it first". One THIS machine owns has no other
    // runner (a move just handed it here), so silence would leave it stopped
    // with nothing on screen: name the folder this machine lacks instead.
    if (
      !noLocalCheckoutBannerActionable({ remote, recordedPath: recordedCwd })
    ) {
      if (owner === deviceId() && recordedCwd) {
        const err = missingResumeFolderError(recordedCwd, peerFailure);
        syncServiceRef.setSessionError(conversationId, err).catch(() => {});
        log(`[REMOTE] resume refused for ${short}: ${err}`);
        return err;
      }
      syncServiceRef.setSessionError(conversationId).catch(() => {});
      log(
        `[REMOTE] resume ${short}: no local checkout and no remote/path to act on — staying silent (cleared any stale banner)`,
      );
      return refused;
    }
    const err = noLocalCheckoutError(remote, recordedCwd);
    syncServiceRef.setSessionError(conversationId, err).catch(() => {});
    log(`[REMOTE] resume refused for ${short}: ${err}`);
    return err;
  }
  log(
    `Cannot auto-resume ${short}: recorded cwd ${recordedCwd ?? "<unknown>"} not found locally; refusing (no $HOME fallback)`,
  );
  return refused;
}

// Clone `remote` into `dest` with this machine's own git credentials (SSH or a
// helper): the person must have access to the repo here, as on the machine the
// session came from. Async, so a large repo never stalls the event loop and the
// other live sessions. A partial clone is removed so a retry starts clean, and
// a folder already holding files is never cloned over.
export async function cloneCheckout(
  remote: string,
  dest: string,
  tag: string,
): Promise<boolean> {
  if (fs.existsSync(dest) && fs.readdirSync(dest).length > 0) {
    log(`${tag} not cloning ${remote}: ${dest} already holds files`);
    return false;
  }
  const created = !fs.existsSync(dest);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  log(`${tag} cloning ${remote} → ${dest}`);
  try {
    await _execFileAsync("git", daemonGitArgs(["clone", remote, dest]), {
      timeout: 10 * 60_000,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return true;
  } catch (cloneErr: any) {
    log(
      `${tag} clone failed: ${(cloneErr?.stderr || cloneErr?.message || String(cloneErr)).slice(0, 200)}`,
    );
    try {
      if (created && fs.existsSync(dest))
        fs.rmSync(dest, { recursive: true, force: true });
    } catch {}
    return false;
  }
}

function validatePath(p: string): string | null {
  if (!p || typeof p !== "string") return null;
  if (!path.isAbsolute(p)) return null;
  if (UNSAFE_PATH_RE.test(p)) return null;
  const resolved = path.resolve(p);
  if (resolved !== p && resolved !== p.replace(/\/+$/, "")) return null;
  if (!fs.existsSync(resolved)) return null;
  return resolved;
}

const SAFE_ARG_RE = /^[a-zA-Z0-9_.\/=:@%+, -]+$/;
function sanitizeBinaryArgs(args: string[]): string[] {
  return args.filter((a) => {
    if (!SAFE_ARG_RE.test(a)) {
      log(`[SECURITY] Rejected unsafe binary arg: ${a}`);
      return false;
    }
    return true;
  });
}

function validateTmuxTarget(target: string): boolean {
  return /^[a-zA-Z0-9_.:-]+$/.test(target);
}

// Terminate one or more process trees. `tmux kill-session` only SIGHUPs the
// pane's foreground group, so claude's children — MCP servers, `caffeinate`,
// tool subprocesses in their own process groups — routinely survive, orphaned to
// init.
//
// The tree is snapshotted ONCE, from a single `ps`, before anything is
// signalled: the parent links only exist while the roots are alive, and a
// descendant whose parent dies first reparents to pid 1 and leaves any later
// walk. killProcessTree then SIGTERMs the whole snapshot at once and hard kills
// only the survivors the table still identifies (ct-49537). Descendants are
// signalled leaves first, roots last.
//
// The ppid walk only sees what is still attached, so reapTargets adds what left
// the tree before the kill: members of a group the tree leads (a dev server
// whose launcher exited) and anything processLineage saw under a member (tool
// shells an agent left behind when it restarted). `spare` roots are walked but
// not signalled.
//
// Returns how many processes were confirmed dead.
async function reapPidTrees(
  rootPids: number[],
  opts: { spare?: number[] } = {},
): Promise<number> {
  return stopReapPlan(await reapPlan(rootPids, opts));
}

type ReapPlan = { roots: number[]; targets: ProcRow[] };

/** Everything stopping `rootPids` stops, from one table read, nothing signalled
 *  yet. `terminals` are the caller's live panes' (terminalOfPath). */
async function reapPlan(
  rootPids: number[],
  opts: { spare?: number[]; terminals?: string[] } = {},
): Promise<ReapPlan> {
  const roots = rootPids.filter(
    (pid) => Number.isInteger(pid) && pid > 1 && pid !== process.pid,
  );
  if (roots.length === 0) return { roots, targets: [] };
  const procs = await snapshotProcessTableAsync({ timeout: 10_000 });
  const { targets } = reapTargets(procs, roots, {
    spare: opts.spare,
    terminals: opts.terminals,
    uid: process.getuid?.(),
    descendsFrom: (row, tree, table) =>
      processLineage.descendsFrom(row, tree, table),
  });
  return { roots, targets };
}

/** Stop a plan's processes. With `recheck`, only those a fresh table still
 *  shows as the same processes: for a plan taken a while before the stop. */
async function stopReapPlan(
  plan: ReapPlan,
  opts: { recheck?: boolean } = {},
): Promise<number> {
  let { targets } = plan;
  if (opts.recheck && targets.length) {
    const live = new Map(
      (await snapshotProcessTableAsync({ timeout: 10_000 })).map((r) => [
        r.pid,
        r,
      ]),
    );
    targets = targets.filter((t) => sameProcess(t, live.get(t.pid)));
  }
  if (targets.length === 0) return 0;
  const detached = targets.filter((t) => t.ppid === 1);
  if (detached.length)
    log(
      `[REAP] ${detached.length} process(es) under ${plan.roots.join(", ")} had left the tree: ${detached
        .slice(0, 6)
        .map((t) => `${t.pid} ${t.command.split(/\s+/)[0]?.split("/").pop()}`)
        .join(", ")}`,
    );
  const { terminated, killed, unverified } = await killProcessTree(targets);
  if (unverified > 0) {
    log(
      `[REAP] ${unverified} of ${targets.length} process(es) under ${plan.roots.join(", ")} survived SIGTERM and could not be identified for SIGKILL`,
    );
  }
  return terminated + killed;
}

/**
 * What stopping a tmux session stops: every pane's tree, in all its windows,
 * and whatever is still on a pane's terminal after its parents exited.
 *
 * A session on a server of its own owns that whole server: the tmux sessions
 * its agent opened from inside the pane (dev servers, a `dev-loop.sh` per
 * service) live there too, and so do processes whose pane has closed, children
 * of the server and of no pane. Then the server's whole tree is the plan and
 * `server` names the socket to stop after it, unless this daemon runs inside it.
 *
 * On the shared server the agent's side sessions are found by the agent's id,
 * which tmux copied into their environment when the agent's client created
 * them (ensureTmuxCarriesSessionIds); tmuxSessionsCreatedBy leaves out any that
 * hosts a live session. `sideSessions` are stopped after the plan.
 *
 * `complete` is false when a tmux read failed and the plan may miss panes the
 * stop would still end (another session's on the session's own server). A
 * side session's failed read leaves it true: any side session refuses a park.
 */
export async function tmuxSessionReapPlan(tmuxSession: string): Promise<
  ReapPlan & {
    panePids: number[];
    server?: string;
    serverPid?: number;
    sideSessions: string[];
    complete: boolean;
  }
> {
  const socket = sessionSocketName(tmuxSession);
  const ownServer =
    hasSessionServer(tmuxSession) &&
    socketOfTmuxEnv(process.env.TMUX) !== socket;
  let panePids: number[] = [];
  let serverPid: number | undefined;
  let sideSessions: string[] = [];
  let complete = true;
  const roots: number[] = [];
  const terminals: string[] = [];
  const addPanes = (stdout: string) => {
    for (const line of stdout.split("\n")) {
      const [pid, tty] = line.trim().split(/\s+/);
      if (Number.isFinite(parseInt(pid, 10))) roots.push(parseInt(pid, 10));
      const terminal = tty ? terminalOfPath(tty) : undefined;
      if (terminal) terminals.push(terminal);
    }
  };
  const PANE_FORMAT = "#{pane_pid} #{pane_tty}";
  try {
    const { stdout } = await tmuxExec(
      ["list-panes", "-s", "-t", tmuxSession, "-F", PANE_FORMAT],
      { timeout: 3000, killSignal: "SIGKILL" },
    );
    addPanes(stdout);
    panePids = [...roots];
    if (ownServer) {
      const pid = parseInt(
        (
          await tmuxExec(
            [
              "-L",
              socket,
              "display-message",
              "-p",
              "-t",
              tmuxSession,
              "#{pid}",
            ],
            { timeout: 3000, killSignal: "SIGKILL" },
          )
        ).stdout.trim(),
        10,
      );
      if (Number.isInteger(pid) && pid > 1) serverPid = pid;
      addPanes(
        (
          await tmuxExec(
            ["-L", socket, "list-panes", "-a", "-F", PANE_FORMAT],
            { timeout: 3000, killSignal: "SIGKILL" },
          )
        ).stdout,
      );
    } else {
      const agentId = await getTmuxSessionOption(
        tmuxSession,
        "@codecast_session_id",
      );
      if (agentId)
        sideSessions = (
          await withTmuxSession(tmuxSession, () =>
            tmuxSessionsCreatedBy(agentId),
          )
        ).filter((name) => name !== tmuxSession);
      for (const name of sideSessions) {
        addPanes(
          (
            await tmuxExec(
              ["list-panes", "-s", "-t", name, "-F", PANE_FORMAT],
              { timeout: 3000, killSignal: "SIGKILL" },
            ).catch(() => ({ stdout: "" }))
          ).stdout,
        );
      }
    }
  } catch {
    complete = false;
  }
  const plan = await reapPlan(serverPid ? [serverPid, ...roots] : roots, {
    spare: serverPid ? [serverPid] : [],
    terminals,
  });
  return {
    ...plan,
    panePids,
    sideSessions,
    complete,
    ...(serverPid ? { server: socket, serverPid } : {}),
  };
}

/** Close what a plan leaves of its tmux: the side sessions, and the session's own server. */
async function closeReapPlanTmux(plan: {
  server?: string;
  sideSessions: string[];
}): Promise<void> {
  for (const name of plan.sideSessions)
    await tmuxExec(["kill-session", "-t", name], { timeout: 3000 }).catch(
      () => {},
    );
  if (plan.server)
    await tmuxExec(["-L", plan.server, "kill-server"], { timeout: 3000 }).catch(
      () => {},
    );
}

const reapPidTree = (rootPid: number): Promise<number> =>
  reapPidTrees([rootPid]);

/** Fed by every resource tick (collectResourceSnapshotNow), read by every reap,
 *  and kept on disk so a restart remembers whose orphans are whose. */
const PROCESS_LINEAGE_FILE = path.join(
  defaultConfigDir(),
  "process-lineage.json",
);
const processLineage = ProcessLineage.load(PROCESS_LINEAGE_FILE);

/** The function that called the caller of this one, for log lines that say who acted. */
function callerName(): string {
  const frame = new Error().stack?.split("\n")[3]?.trim() ?? "";
  return frame.replace(/^at (async )?/, "").split(" ")[0] || "unknown";
}

// Fully terminate a tmux session: reap every pane's process tree (so no orphaned
// claude/MCP/caffeinate survives), THEN kill the session. Order matters — once
// the session is gone we can't enumerate its pane pids. All panes go into one
// reap so the whole session costs one `ps` and one grace window.
//
// Only a session codecast created is destroyed. An agent the user started by
// hand inside their own tmux resolves to that session too (findTmuxPaneForTty),
// and an auth restart once took the user's whole terminal down with it
// (2026-09-28). Callers that hold the agent's pid reap its tree separately, so
// the agent still stops and the user's shell and other windows survive.
export async function killTmuxSessionAndTree(
  tmuxSession: string,
  reason?: string,
): Promise<void> {
  if (!validateTmuxTarget(tmuxSession)) return;
  if (!isCodecastCreatedTmuxName(tmuxSession)) {
    log(`[REAP] Left tmux ${tmuxSession} standing: codecast did not create it`);
    return;
  }
  // Every pane codecast destroys passes here, so this line is the one record
  // of which pane died and who asked. Without a reason, the calling function's
  // name says it (the daemon runs from source, so names survive).
  const by = reason ?? callerName();
  const plan = await tmuxSessionReapPlan(tmuxSession).catch(() => null);
  const panePids = plan?.panePids ?? [];
  if (plan) await stopReapPlan(plan).catch(() => 0);
  if (plan?.sideSessions.length)
    await closeReapPlanTmux({ sideSessions: plan.sideSessions });
  try {
    await tmuxExec(
      plan?.server
        ? ["-L", plan.server, "kill-server"]
        : ["kill-session", "-t", tmuxSession],
    );
    log(
      `[KILL] tmux=${tmuxSession} panes=${panePids.join(",") || "-"} by=${by}`,
    );
  } catch (err) {
    // Reaping the last pane ends a session's own server before kill-server runs, so "no server" is the
    // ordinary outcome. A live session that refused is worth seeing.
    if (isTmuxSessionMissingError(err))
      log(
        `[KILL] tmux=${tmuxSession} already gone once its panes were reaped panes=${panePids.join(",") || "-"} by=${by}`,
      );
    else
      log(
        `[KILL] tmux=${tmuxSession} kill-session failed (${err instanceof Error ? err.message.split("\n")[0] : String(err)}) panes=${panePids.join(",") || "-"} by=${by}`,
        panePids.length ? "warn" : "info",
      );
  }
  // Release the OAuth refresh gate now rather than on the next reconcile: when
  // this was the last claude on the keychain login, the drain listener fires a
  // usage refetch, and a ten minute wait for it is a stale meter (ct-49526).
  markClaudeSessionEnded(tmuxSession);
  // The pane's surface is gone. Anything still alive in its process tree that
  // survived the reap above speaks for nothing now, so its hook posts are
  // dropped until a new launch re-fences the name (ct-49532).
  launchTokenLedger().retirePane(tmuxSession);
  markCodexPaneEnded(tmuxSession);
}

// A gap shorter than this is neither a suspend nor a freeze worth recovering
// from: machines do not sleep for five seconds, and the loop is allowed to be
// late under load. Short gaps therefore always count as load: a 5s sleep is not
// a thing, and a 5s blocked spawn is real.
// One name for one policy. Both loop watchers ask "did the machine sleep" and
// both answer with this floor: the tick monitor below, and the freeze probe's
// CPU rule (isSuspendGap). Tuning it in one place used to leave the two
// watchers disagreeing about the same window. Exported for tests.

// The one rule both loop watchers use to answer "did the machine sleep during
// this window". The wall clock runs through a suspend and the monotonic clock
// does not, so the difference between the two gaps IS the time spent asleep.
// The bar is a parameter because the two watchers measure different windows:
// the tick monitor sees one 30s or 60s timer gap and needs an absolute floor
// under it, while the freeze probe sees 100ms ticks and asks instead whether
// the sleep was a large FRACTION of the gap. One name, two bars, so the next
// reader cannot pick whichever rule they find first.

// "Did the machine sleep in this window" — a different question from
// classifyTickGap's "was the loop pinned in it", and one window can answer yes
// to both.
// The wake work (restart the watcher, sweep for unsynced files, clear the
// backend outage clock) is owed to the sleep whatever the loop did around it:
// the FSEvents stream can go silent across a suspend without erroring, and a
// stall verdict on the same window must not swallow that recovery.

export function classifyTickGap(
  elapsedMs: number,
  cpuMs: number,
  monoElapsedMs?: number,
): "sleep" | "stall" {
  if (monoElapsedMs === undefined)
    return cpuMs >= elapsedMs * 0.2 ? "stall" : "sleep";
  return sawSuspend(elapsedMs, monoElapsedMs) &&
    monoElapsedMs < SUSPEND_GAP_MIN_MS
    ? "sleep"
    : "stall";
}

export function classifyTickWindow(
  elapsedMs: number,
  cpuMs: number,
  monoElapsedMs: number,
): { stalled: boolean; recover: boolean } {
  return {
    stalled: classifyTickGap(elapsedMs, cpuMs, monoElapsedMs) === "stall",
    recover: sawSuspend(elapsedMs, monoElapsedMs),
  };
}

// Backend outage clock behind the self-heal restart. It must count only time the
// backend was unreachable while the machine was AWAKE. A closed lid on battery
// yields short maintenance wakes with no network: each one fails the heartbeat
// and starts the clock, and the first real wake then reads "recovered after
// 1701s down" and restarts a healthy daemon (2026-08-16, mid-delivery). A
// suspend therefore clears the clock; a still-dead backend after wake restarts
// it from the wake, and the 3-minute threshold applies from there. An event
// loop stall clears it for the same reason: the daemon was not polling, so
// the window is not a stuck connection, and restarting into the boot that
// stalled only repeats the stall (2026-09-15: two self-heal restarts in 33
// minutes, each one re-freezing on watcher setup).
export class BackendOutageClock {
  private downSince = 0;
  markFailure(now = Date.now()): void {
    if (this.downSince === 0) this.downSince = now;
  }
  /** Length of the outage that just ended, in ms; 0 when there was none. */
  markSuccess(now = Date.now()): number {
    if (this.downSince === 0) return 0;
    const downFor = now - this.downSince;
    this.downSince = 0;
    return downFor;
  }
  /** The daemon was not running for part of the window — asleep, or its
   *  event loop frozen — so the outage it was measuring is not evidence of
   *  a stuck connection. A restart on a frozen loop is what turned a boot
   *  freeze into a restart loop (2026-09-15): every self-heal re-ran the
   *  boot that froze, and each freeze read as another outage. */
  noteGap(): void {
    this.downSince = 0;
  }
}
const backendOutage = new BackendOutageClock();

// Sleep/wake detection: if the last tick was more than 30s ago, we probably just woke from sleep.
// During the wake grace period, skip polling to let tmux recover and avoid zombie accumulation.
// The grace period applies to stalls too — after the loop unfreezes, a short polling
// pause helps drain the backlog before piling new work on.
let lastTickTime = Date.now();
let lastTickMono = performance.now();
let lastTickCpu = process.cpuUsage();
const WAKE_GRACE_PERIOD_MS = 5_000;
let wakeGraceUntil = 0;
setInterval(() => {
  const now = Date.now();
  const nowMono = performance.now();
  const elapsed = now - lastTickTime;
  const monoElapsed = nowMono - lastTickMono;
  const cpuDelta = process.cpuUsage(lastTickCpu);
  lastTickCpu = process.cpuUsage();
  if (elapsed > SUSPEND_GAP_MIN_MS) {
    const cpuMs = (cpuDelta.user + cpuDelta.system) / 1000;
    wakeGraceUntil = now + WAKE_GRACE_PERIOD_MS;
    const { stalled, recover } = classifyTickWindow(
      elapsed,
      cpuMs,
      monoElapsed,
    );
    if (stalled) {
      log(
        `Event-loop stall (${Math.round(Math.min(elapsed, monoElapsed) / 1000)}s of loop time, ${Math.round(elapsed / 1000)}s wall, ${Math.round(cpuMs / 1000)}s CPU), grace period until ${new Date(wakeGraceUntil).toISOString()}`,
      );
    }
    if (recover) {
      log(
        `Sleep detected (${Math.round(elapsed / 1000)}s gap), grace period until ${new Date(wakeGraceUntil).toISOString()}`,
      );
    }
    // The outage clock asks whether the daemon was running, so a suspend and a
    // stall both clear it: a poll that could not run says nothing about the
    // connection.
    if (stalled || recover) backendOutage.noteGap();
  }
  lastTickTime = now;
  lastTickMono = nowMono;
}, 5_000);
function isInWakeGrace(): boolean {
  return Date.now() < wakeGraceUntil;
}

const CONFIG_DIR = defaultConfigDir();

// On the cloud host the idle watchdog (provisionLinux.ts cast-idle-check) reads
// this file's mtime instead of counting claude processes: a dormant session's
// process is still alive but doing nothing, and counting it kept the box awake
// and billing forever. The daemon touches it when work actually happens —
// a delivered message, transcript output, a launch — throttled to one write per
// 30s. On a laptop this is a no-op.
const HOST_ACTIVITY_FILE = path.join(CONFIG_DIR, "host-active");
let lastHostActivityTouch = 0;
function touchHostActivity(): void {
  if (!isRemoteDevice()) return;
  const now = Date.now();
  if (now - lastHostActivityTouch < 30_000) return;
  lastHostActivityTouch = now;
  try {
    fs.writeFileSync(HOST_ACTIVITY_FILE, String(now));
  } catch {
    /* best-effort */
  }
}
const CONFIG_FILE = path.join(CONFIG_DIR, "config.json");
const STATE_FILE = path.join(CONFIG_DIR, "daemon.state");
const PID_FILE = path.join(CONFIG_DIR, "daemon.pid");
const VERSION_FILE = path.join(CONFIG_DIR, "daemon.version");
// The build id of the code this daemon is running, written beside the version
// so a CLI deciding whether to bounce it can ask "did the daemon's code change"
// instead of "is the version string different". Missing file = a daemon from
// before this existed, and every reader falls back to the version compare.
const BUILD_FILE = path.join(CONFIG_DIR, "daemon.build");
// Learned project-path map: basename/recorded-path -> local dir, auto-populated from
// repos observed locally (see recordProjectMapping). Lets cross-machine forks resume
// in the right working directory even when the repo lives off the convention paths.
const PROJECT_MAP_FILE = path.join(CONFIG_DIR, "project-paths.json");
const APP_SERVER_THREADS_FILE = path.join(
  CONFIG_DIR,
  "app-server-threads.json",
);
const PID_FILE_STALE_GRACE_MS = 2_000;

// `Config` (the ~/.codecast/config.json shape) is unified in ./config/types.ts —
// the faithful union of every field the daemon, the CLI (index.ts), and the claude
// wrapper read/write into the same file. Imported above.

/**
 * Build the launch args for a BLANK/fresh agent session (one with no transcript
 * to resume): the user's configured base args plus the default permission flags
 * (bypassPermissions by default), de-duplicated.
 *
 * Every blank-spawn path MUST funnel through here so a fresh session enters the
 * SAME permission mode as start_session and auto-resume. A bare `claude` (no
 * `--permission-mode`) inherits the project's own non-bypass default — which is
 * `dontAsk`, i.e. silently deny every tool — and that reads to the user as "the
 * thread started without bypass permissions, but only sometimes" (only when
 * session creation routes through a blank-fallback path rather than the normal
 * start/resume). jsonlBypass is always false here: there is no transcript.
 *
 * A claude launch takes an assigned `--session-id`, as start_session does:
 * Claude writes no transcript until its first turn, so a blank pane nobody
 * types into can only be linked to its conversation by an id known up front.
 */
export function buildBlankLaunchArgs(
  agentType: AgentClientId,
  config: Config | null | undefined,
  assignedClaudeSessionId?: string,
): string[] {
  return buildLaunchArgs({
    agentType,
    configuredArgs: getAgentArgs(config, agentType) ?? "",
    permFlags: getPermissionFlags(agentType, config),
    defaultFlags: null,
    assignedClaudeSessionId,
  }).binaryArgs;
}

function resolveCodexPermissionDefaults(_config?: Config | null) {
  return codexApprovalSettings;
}

const AUTH_FAILURE_THRESHOLD = 5;
const WATCHDOG_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const RECONCILIATION_INTERVAL_MS = 60 * 60 * 1000; // 10 minutes
const VERSION_CHECK_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const LOG_FLUSH_INTERVAL_MS = 15 * 1000; // 15 seconds - flush more frequently
// Set while paced continues from a switch are still being enqueued. A later
// switch_account must not move the fleet out from under them: the continues
// would land on the account it moved to. Cleared when the pace finishes.
let pacedAccountRevive: { profile: string; pending: number } | null = null;
const EVENT_LOOP_CHECK_INTERVAL_MS = 30 * 1000; // 30 seconds
const EVENT_LOOP_LAG_THRESHOLD_MS = 60 * 1000; // 1 minute of lag = frozen
// External-watchdog staleness threshold lives in supervision.ts
// (DAEMON_HEARTBEAT_STALE_MS) so the shell script and the compiled pass agree.
const STUCK_CONNECTION_THRESHOLD_MS = 3 * 60 * 1000; // 3 min disconnected = stuck, trigger self-heal
const SELF_HEAL_COOLDOWN_MS = 10 * 60 * 1000; // 10 min between self-heal restarts

let syncServiceRef: SyncService | null = null;
bindRemoteHostLinks({
  syncService: () => syncServiceRef,
  readConfig,
  runCastCommand,
});
bindClaudeAccountFlows({
  syncService: () => syncServiceRef,
  sendHeartbeat,
  tmuxExec,
  tmuxExecSync,
  killTmuxSessionAndTree,
  reconcileLiveClaudeGate,
});
bindTranscriptPassHost({
  SAFE_ENV,
  activeConfig: () => activeConfig,
  cacheSessionProcess,
  cloudAgents: () => cloudAgents,
  conversationCacheRef: () => conversationCacheRef,
  decodeProjectDirName,
  deleteStartedSession,
  deltaSessionTitle,
  execAsync,
  findCachedSessionIdForConversation,
  findSessionProcess,
  findTmuxPaneForTty,
  findWorkspacePathForCursorConversation,
  getGitInfo,
  handleAuthFailure,
  isAppServerOwnedCodexTranscript,
  isSyncPaused,
  latestTurnStartTs,
  markTurnStarted,
  normalizeTty,
  psSnapshotLines,
  pushSessionIdBinding,
  readConfig,
  readConversationCache,
  readDaemonState,
  registerManagedStartedSession,
  resetAuthFailureCount,
  saveConversationCache,
  savePlanModeCache,
  sendAgentStatus,
  startCodexPermissionPoller,
  stopManagedSessionHeartbeat,
  syncServiceRef: () => syncServiceRef,
  syncSkillsForConversation,
  tmuxExec,
  transcriptGitInfo,
  transcriptWarningLevel,
  tryRegisterSessionProcess,
});
bindResumeHost({
  SAFE_ENV,
  activeConfig: () => activeConfig,
  agentProcessVerdict,
  assertResumePaneReplaceable,
  claudeSdkBackend: () => claudeSdkBackend,
  clearHibernationPark,
  cloudAgents: () => cloudAgents,
  conversationCacheRef: () => conversationCacheRef,
  conversationForbidsResurrection,
  decodeProjectDirName,
  ensureManagedSessionHeartbeat,
  execAsync,
  findAgentPidInTree,
  findSessionProcess,
  findTmuxPaneForTty,
  isTmuxAgentAlive,
  mapSessionToConversation,
  paneRouteVerdict,
  processDeclaredSession,
  readConfig,
  readConversationCache,
  reapOrphanedAgent,
  rebindConversationSession,
  recordProjectMapping,
  refuseResumeNoLocalCheckout,
  regenerationCwd,
  repoCheckoutRoot,
  resolveResumeCwdOrRefuse,
  resolveSessionId,
  resolveTranscriptProjectPath,
  resumeInnerForTests: () => resumeInnerForTests,
  resumeOwnerVerdict,
  resumeTransferTouchMs: () => resumeTransferTouchMs,
  sendAgentStatus,
  setTmuxSessionOption,
  stampCodexPaneAccount,
  startCodexPermissionPoller,
  stopCodexPermissionPoller,
  stopManagedSessionHeartbeat,
  syncServiceRef: () => syncServiceRef,
  tmuxAgentLiveness,
  tmuxExec,
  tmuxExecSync,
  typeIntoPane,
  writeGrokStableRulesFile,
});
bindGitSweepHost({
  SAFE_ENV,
  activeConfig: () => activeConfig,
  cloudAgents: () => cloudAgents,
  conversationCacheRef: () => conversationCacheRef,
  currentHeartbeatSessions,
  execAsync,
  getAuthToken,
  getSiteUrl,
  readConfig,
  readConversationCache,
  runBounded,
  syncServiceRef: () => syncServiceRef,
});
// Loaded on the first heartbeat, off the daemon's boot graph (bench/bootGraph.guard.test.ts).
let lineSlotsReporter: import("./lineSlots.js").LineSlotsReporter | null = null;

// Home mirror fan-out (cloud/mirror): this laptop's instruction files and
// agent config to every reachable host. It runs in its own process
// (`cast cloud mirror-run`, supervised by startMirrorProcess): a build walks,
// reads and credential-scans every context file, and in-process that froze
// this loop for 10 to 18 seconds a minute (2026-09-22). The runner keeps the
// credential loop's cadence: a hash-gated tick every minute, a stamp-verified
// one every 30 minutes, and a host whose push failed is left alone until the
// local hash changes or the periodic tick — a push that retried every minute
// would keep a broken box awake (its idle watchdog counts inbound ssh as
// activity). Its log lines land here under [MIRROR].
let mirrorProcess: ReturnType<typeof startMirrorProcess> | undefined;

let browserLinks: import("./cloud/browserLink.js").BrowserLinks | null = null;
let retryQueueRef: RetryQueue | null = null;
// The Claude Code cloud poller, when running: delivery and the create path ask
// it whether a session is a cloud mirror (claudeCloud.ts).
let claudeCloudRef: ClaudeCloudWatcher | null = null;
function applyClaudeCloudSync(enabled: boolean): void {
  if (enabled) claudeCloudRef?.start();
  else claudeCloudRef?.stop();
}
let conversationCacheRef: ConversationCache | null = null;

const sessionProcessLifecycle = startSessionProcessLifecycle({
  load: (host) =>
    import("@codecast/session-process").then(
      ({ createSessionProcessService }) =>
        sharedSupervisorBus().then((bus) =>
          createSessionProcessService({ bus, host }),
        ),
    ),
  log,
  logError,
});

async function loadSessionProcessHost() {
  const { buildSessionProcessHost } = await import("./session-process-host.js");
  return buildSessionProcessHost({
    configDir: CONFIG_DIR,
    platform,
    safeEnv: SAFE_ENV,
    log,
    execCommand: (cmd, opts) => execAsync(cmd, opts),
    execFile: _execFileAsync,
    hasTmux,
    tmuxExec,
    findTmuxPaneForTty,
    findTmuxSessionsById: (sessionId) =>
      findTmuxSessionsById(sessionId, tmuxExec),
    isTmuxSessionMissingError,
    normalizeTty,
    isStaleLaunchToken: (token) => launchTokenLedger().isStaleToken(token),
    pidsWithFileOpen,
    isDaemonGuessForSubagent,
    findSessionJsonlPath,
    readFileHeadLines,
    sessionRegistryProcessAlive,
    hasManagedHeartbeat: (sessionId) => managedHeartbeatSessions.has(sessionId),
    ensureManagedHeartbeat: (sessionId, source) =>
      ensureManagedSessionHeartbeat(sessionId, source),
    readConversationCache,
    registerManagedSession: (sessionId, pid, tmuxSession, conversationId) =>
      syncServiceRef?.registerManagedSession(
        sessionId,
        pid,
        tmuxSession,
        conversationId,
      ),
    listManagedSessions: () => syncServiceRef?.listManagedSessions(),
    isInWakeGrace,
    ownsCodexThread: (sessionId) =>
      Boolean(codexOwnedPilot?.ownsThread(sessionId)),
    cwdMatchCandidates,
    processCache: sessionProcessCache,
    deadClaims,
    ownership: {
      isSessionFileIndexReady: () => sessionFileIndexReady,
      sessionFileIndexHome: () => sessionFileIndexHome,
      sessionFileIndexGeneration: () => sessionFileIndexGeneration,
      getCodexRolloutPath: (sessionId) => codexRolloutIndex?.get(sessionId),
      hasCodexRolloutPath: (sessionId) =>
        Boolean(codexRolloutIndex?.has(sessionId)),
      getSessionFileInfo: (sessionId) => sessionFileIndex?.get(sessionId),
      ensureSessionFileIndex,
      findSessionFile: (sessionId) => findSessionFile(sessionId),
      freshSessionObservation,
      learnSessionFile,
      readCodexSessionMetaHead,
      readCodexSessionMetaHeadAsync,
      runBounded,
    },
    teardown: {
      validateTmuxTarget,
      getTmuxSessionOption,
      killTmuxSessionAndTree,
      reapPidTree,
      isPidAlive,
      detectSessionAgentType,
      buildReverseConversationCache,
      startedSessionTmuxFor: (conversationId) =>
        startedSessionTmux.get(conversationId),
      persistedAppServerCwdFor: (conversationId) =>
        persistedAppServerThreads.get(conversationId)?.cwd,
      claudeSdkCwdFor: (conversationId) =>
        claudeSdkBackend?.specFor(conversationId)?.cwd,
      forgetClaudeSdkSession: async (conversationId) => {
        await claudeSdkBackend?.stop(conversationId, { forget: true });
      },
      teardownConversationBackendsLive,
      forgetProcessExecutionConversation,
      markSessionCompletedAndStopStatus: (conversationId, threadId) => {
        if (!syncServiceRef) return;
        syncServiceRef
          .markSessionCompleted(conversationId)
          .catch(logConvexFailure);
        sendAgentStatus(syncServiceRef, conversationId, threadId, "stopped");
      },
      sendStoppedAgentStatus: (conversationId, sessionId) => {
        if (!syncServiceRef) return;
        sendAgentStatus(syncServiceRef, conversationId, sessionId, "stopped");
      },
      tmuxPaneCwd,
      reapOrphanEngines: (sessionId) =>
        reapOrphanEngines(sessionId).catch((e) =>
          reaperLog(
            `engine reap for ${shortId(sessionId)} failed: ${(e as Error)?.message ?? e}`,
            false,
          ),
        ),
      clearSessionTrackingForKill,
      clearSessionRuntimeTracking: (sessionId) => {
        stopManagedSessionHeartbeat(sessionId);
        stopCodexPermissionPoller(sessionId);
        forgetHibernationPark(sessionId);
        sessionProcessCache.delete(sessionId);
        resumeInFlight.delete(sessionId);
        resumeInFlightStarted.delete(sessionId);
      },
      clearConversationResumeState,
      releaseSessionMadeWorktrees: (sessionId, cwd) =>
        releaseSessionMadeWorktrees(sessionId, cwd, log),
      releaseSessionWorktree: (cwd, conversationId) =>
        releaseSessionWorktree(
          cwd,
          log,
          (p) =>
            syncServiceRef
              ? syncServiceRef.isWorktreeShared(conversationId, p)
              : Promise.reject(new Error("No session roster")),
          runTreesInUseVia(liveWorkflowRunIds),
        ),
      resumeSessionCache,
      paneFollowsFleetAccount: (paneNames) => {
        const pane = liveClaudeSessions().find((s) => paneNames.has(s.id));
        return pane
          ? { matched: true, followsFleet: pane.account === FLEET_GATE_ACCOUNT }
          : { matched: false, followsFleet: false };
      },
    },
  });
}

async function ensureSessionProcess(): Promise<SessionProcessFacade> {
  const service = await sessionProcessLifecycle.ensure(loadSessionProcessHost);
  if (!service) throw new Error("Session process service unavailable");
  return service;
}

export function ensureSessionProcessForTests(): Promise<SessionProcessFacade> {
  return ensureSessionProcess();
}

function sessionProcessService(): SessionProcessFacade {
  const service = sessionProcessLifecycle.service;
  if (!service) throw new Error("Session process service unavailable");
  return service;
}

/** Test hook: forget the index so the next lookup re-walks. */
export function resetSessionFileIndexForTests(): void {
  resetSessionFileIndex();
  if (sessionProcessLifecycle.service) {
    sessionProcessService().clearOwnershipCacheSync();
  }
}
export async function refreshRecentSessionFileForTests(
  sessionId: string,
  codexOnly = false,
): Promise<void> {
  await ensureSessionProcess().catch(() => undefined);
  await refreshRecentSessionFile(sessionId, codexOnly);
}

// Cloud agent providers (cloudAgents/): each one's mirror watcher, started
// with the transcript watchers, and the conversations that run on its agents.
const cloudAgents = new CloudAgentRegistry(
  cloudAgentAdapters(CONFIG_DIR, { runLogin: runCloudAgentLogin }),
  {
    bindSession: (conversationId, agentId, projectPath, repoUrl) => {
      if (conversationCacheRef) {
        conversationCacheRef[agentId] = conversationId;
        saveConversationCache(conversationCacheRef);
      }
      void pushSessionIdBinding(
        conversationId,
        agentId,
        projectPath,
        projectPath,
        repoUrl,
      );
    },
    agentForConversation: (conversationId) =>
      buildReverseConversationCache(
        conversationCacheRef ?? readConversationCache(),
      )[conversationId],
    setStatus: (conversationId, status) => {
      syncServiceRef
        ?.updateSessionAgentStatus(conversationId, status)
        .catch(logConvexFailure);
    },
    addLine: async (conversationId, line) => {
      await syncServiceRef
        ?.addMessages({
          conversationId,
          messages: [
            {
              messageUuid: line.key,
              role: line.role,
              content: line.content,
              ...(line.subtype ? { subtype: line.subtype } : {}),
              timestamp: Date.now(),
            },
          ],
        })
        .catch(logConvexFailure);
    },
    enqueueMessage: async (conversationId, content, clientId) => {
      if (!syncServiceRef) throw new Error("not connected");
      await syncServiceRef.enqueueUserMessage(
        conversationId,
        content,
        clientId,
        { human: true },
      );
    },
    // A cloud agent has no local process: the daemon that mirrors and drives it
    // hosts it (registered, heartbeat), the way it hosts a Codex app-server
    // thread, unless another live device already does.
    hostSession: async (sessionId, conversationId) => {
      if (!syncServiceRef) return "failed";
      const res = await syncServiceRef.registerManagedSession(
        sessionId,
        process.pid,
        undefined,
        conversationId,
      );
      if (!res) return "failed";
      if (res.notOwner) return "not_owner";
      ensureManagedSessionHeartbeat(sessionId);
      return "hosted";
    },
    releaseSession: (sessionId) => stopManagedSessionHeartbeat(sessionId),
    // The placement is a checkout's root (resolveRepoDir), or the folder inside one the session started in.
    placeSession: async (sessionId, cwd) =>
      !!syncServiceRef &&
      !!(await syncServiceRef.updateProjectPath(
        sessionId,
        cwd,
        (await repoRootFor(cwd)) ?? cwd,
      )),
    retitleSession: async (conversationId, title, replaces) => {
      try {
        await syncServiceRef?.updateTitle(conversationId, title, { replaces });
        return !!syncServiceRef;
      } catch (err) {
        logConvexFailure(err);
        return false;
      }
    },
    markArchived: async (conversationId, archived) => {
      try {
        await syncServiceRef?.setCloudAgentArchived(conversationId, archived);
        return !!syncServiceRef;
      } catch (err) {
        logConvexFailure(err);
        return false;
      }
    },
    log: (msg) => log(msg),
  },
);
/** Providers that can check a key before it is stored (Settings → Provider keys). */
const verifyProviderKey: ProviderKeyVerifier = (provider, apiKey) =>
  cloudAgents.verifyKey(provider, apiKey);
let daemonVersion: string | undefined;
let activeConfig: Config | null = null;
/** Test seam: the config the sync passes judge a transcript's folder by. */
export function setActiveConfigForTests(config: Config | null): void {
  activeConfig = config;
}
const platform = process.platform;

// A workflow run executes in a tmux pane of its own (`cast workflow run-daemon`,
// which resumes a row a runner already took past its start). Both a
// run_workflow command and the resume sweep start one here. A run a live
// runner holds is left alone, and so is a pane still starting its runner
// (paneReplaceable); a pane a dead runner left is replaced.
async function launchWorkflowRun(
  siteUrl: string,
  apiToken: string,
  runId: string,
): Promise<{ tmux_session: string } | { error: string }> {
  const holder = liveRunnerPid(runId);
  if (holder)
    return { error: `run ${runId} is already driven by pid ${holder}` };
  if (!hasTmux()) return { error: "tmux is not installed" };
  const tmuxSession = runPaneName(runId);
  let pane: { command: string; createdS: number } | null = null;
  try {
    // list-panes, not display-message: display-message answers for a missing session with empty output and exit 0.
    // A printable separator: the routed tmux path prints a tab as "_", which read a dead runner's shell as "bash_1791761667", never replaceable.
    const [command, created] = tmuxExecSync(
      [
        "list-panes",
        "-s",
        "-t",
        `=${tmuxSession}`,
        "-F",
        "#{pane_current_command}|#{session_created}",
      ],
      { timeout: 5000 },
    )
      .trim()
      .split("\n")[0]
      .split("|");
    pane = { command: command ?? "", createdS: Number(created) || 0 };
  } catch {
    /* no pane */
  }
  if (!paneReplaceable(pane, Date.now() / 1000)) {
    log(
      `[REMOTE] Workflow run ${runId} already has its pane ${tmuxSession} (${pane!.command}); not launching it twice`,
    );
    return { tmux_session: tmuxSession };
  }
  let projectPath = process.env.HOME || "/tmp";
  try {
    const resp = await fetch(`${siteUrl}/cli/workflow-runs/get`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_token: apiToken, run_id: runId }),
    });
    const data = (await resp.json()) as any;
    const vp = data.run?.project_path
      ? validatePath(data.run.project_path)
      : null;
    if (vp) projectPath = vp;
  } catch {}
  if (pane)
    try {
      tmuxExecSync(["kill-session", "-t", `=${tmuxSession}`], {
        timeout: 5000,
      });
    } catch {
      /* none left */
    }
  const { cmd: castCmd, prefixArgs: castPrefix } = resolveCastInvocation();
  const cmdText = runPaneLaunchLine([castCmd, ...castPrefix], runId);
  try {
    await tmuxExec(
      [
        "new-session",
        "-d",
        ...TMUX_SIZE_ARGS,
        "-s",
        tmuxSession,
        "-c",
        projectPath,
      ],
      { timeout: 5000 },
    );
    await typeIntoPane(tmuxSession, cmdText);
    log(`[REMOTE] Started workflow run ${runId} in tmux: ${tmuxSession}`);
    return { tmux_session: tmuxSession };
  } catch (spawnErr) {
    return {
      error: `Failed to start workflow: ${spawnErr instanceof Error ? spawnErr.message : String(spawnErr)}`,
    };
  }
}

// A run outlives its runner (workflow/runResume.ts): the live runs this
// machine drove whose runner is gone (a reboot, a crash, a closed pane)
// continue where they stand. At most three resumes a run in six hours, so a
// runner that dies on start is not restarted forever.
const WORKFLOW_RESUME_TICK_MS = 2 * 60_000;
const workflowResumes = new Map<string, number[]>();
const runnerRestarts = new Map<string, number>();
async function fetchLiveRunsOnDevice(): Promise<LiveRunsOnDevice | null> {
  const siteUrl = getSiteUrl();
  const token = getAuthToken();
  if (!siteUrl || !token) return null;
  const resp = await fetch(`${siteUrl}/cli/workflow-runs/live-on-device`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_token: token, device: deviceId() }),
  });
  const data = (await resp.json().catch(() => null)) as
    | (LiveRunsOnDevice & { error?: string })
    | null;
  if (!resp.ok || !data || data.error || !Array.isArray(data.runs)) return null;
  for (const id of data.failed ?? [])
    log(
      `[WORKFLOW] ${id} stayed pending with no runner; failed it so it can be rerun`,
    );
  return data;
}

/** The runs live on this machine (workflow/liveRuns.ts); null keeps every run tree (worktreeGc.ts). */
async function liveWorkflowRunIds(): Promise<Set<string> | null> {
  return liveRunIdsOf(await fetchLiveRunsOnDevice().catch(() => null));
}

async function resumeOrphanedWorkflowRuns(): Promise<void> {
  await closeDeadRunPanes(async (args) => {
    const r = await tmuxRunAsync(args, { timeout: 5000 });
    if (r.status !== 0) throw new Error(r.stderr || `tmux ${args[0]} failed`);
    return r.stdout;
  }, log);
  const data = await fetchLiveRunsOnDevice();
  const siteUrl = getSiteUrl();
  const token = getAuthToken();
  if (!data || !siteUrl || !token) return;
  const now = Date.now();
  for (const run of data?.runs ?? []) {
    const pid = liveRunnerPid(run.run_id);
    const resumes = (workflowResumes.get(run.run_id) ?? []).filter(
      (t) => now - t < 6 * 60 * 60_000,
    );
    if (
      pid &&
      restartsForNewerFlow(
        run,
        runnerRestarts.get(run.run_id),
        resumes.length < 3,
      )
    ) {
      // SIGTERM is the machine going away under the runner: the run stays live, and the next pass resumes it here.
      runnerRestarts.set(run.run_id, run.restart_at!);
      log(
        `[WORKFLOW] ${run.run_id} moved onto newer flow versions while waiting at ${run.current_node_id ?? "a gate"}; restarting its runner on them`,
      );
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        /* already gone */
      }
    }
    if (pid) continue;
    if (!governor.admit("workflow_resume", run.run_id)) {
      log(`[WORKFLOW] resume of ${run.run_id} held: machine ${describeLoad()}`);
      continue;
    }
    // A runner launched a moment ago has not claimed the run yet.
    if (now - run.updated_at < WORKFLOW_RESUME_TICK_MS) continue;
    if (resumes.length >= 3) continue;
    workflowResumes.set(run.run_id, [...resumes, now]);
    log(
      `[WORKFLOW] ${run.run_id} has no runner here; resuming it at ${run.current_node_id ?? "its start"}`,
    );
    const started = await launchWorkflowRun(siteUrl, token, run.run_id);
    if ("error" in started)
      log(`[WORKFLOW] resume of ${run.run_id} failed: ${started.error}`);
  }
}

function getSiteUrl(): string | null {
  const config = activeConfig || readConfig();
  return config?.convex_url ? resolveSiteUrl(config) || null : null;
}

function getAuthToken(): string | null {
  const config = activeConfig || readConfig();
  return config?.auth_token || null;
}

async function flushRemoteLogsViaHttp(): Promise<void> {
  if (remoteLogQueue.length === 0) return;
  const siteUrl = getSiteUrl();
  const token = getAuthToken();
  if (!siteUrl || !token) return;

  const logsToSend = remoteLogQueue.splice(0, 100);
  const logsWithMeta = logsToSend.map((l) => ({
    ...l,
    daemon_version: daemonVersion,
    platform,
  }));

  try {
    const response = await fetch(`${siteUrl}/cli/log-batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_token: token, logs: logsWithMeta }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      remoteLogQueue.unshift(...logsToSend);
      persistLogQueue();
    }
  } catch {
    remoteLogQueue.unshift(...logsToSend);
    persistLogQueue();
  }
}

function sendLogImmediate(
  level: LogLevel,
  message: string,
  metadata?: RemoteLog["metadata"],
): void {
  const siteUrl = getSiteUrl();
  const token = getAuthToken();
  if (!siteUrl || !token) return;

  fetch(`${siteUrl}/cli/log`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      api_token: token,
      level,
      message: message.slice(0, 2000),
      metadata,
      cli_version: daemonVersion,
      platform,
    }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => {});
}
// Coalesce a streaming agent's rapid JSONL appends into fewer, fatter addMessages
// batches. Each batch is a server mutation that reads+patches the conversation
// hot-doc and schedules side-effects, so cutting batch count is the cheapest way to
// relieve a saturated backend when many sessions sync at once. 300ms keeps the web
// view feeling near-live; maxWait flushes a session that never pauses.
const MESSAGE_SYNC_DEBOUNCE: InvalidateSyncOptions = {
  debounceMs: 300,
  maxWaitMs: 2_000,
};
const lastWorkingStatusSent = new Map<string, number>();
const WORKING_STATUS_THROTTLE_MS = 10_000;
const lastSentAgentStatus = new Map<string, AgentStatus>();
const lastAgentStatusSentAt = new Map<string, number>();

// Advance a session's turn-start mark, monotonic. Timestamps come from the
// transcript (the user turn's own clock), so a lagging sync can never spend a
// stamp that was written later in real time.
export function markTurnStarted(sessionId: string, ts: number): void {
  if (ts > (turnStartedAt.get(sessionId) ?? 0))
    turnStartedAt.set(sessionId, ts);
  // The previous turn's completion stamp names a turn that is over; this turn
  // mints its own at its Stop.
  turnCompletedAtBySession.delete(sessionId);
}

// When the lead turn behind each session's CURRENT settle ended (ms). Stamped
// by the Stop hook, dropped by the next turn start, so the value always names
// the turn the current status belongs to.
const turnCompletedAtBySession = new Map<string, number>();
export function markTurnCompleted(sessionId: string, ts: number): void {
  turnCompletedAtBySession.set(sessionId, ts);
}
export function turnCompletedAtFor(sessionId: string): number | undefined {
  return turnCompletedAtBySession.get(sessionId);
}

// When this session's newest turn started, or null if none is on record. The
// /hook/status route feeds this mark (publishHookStatus → sendAgentStatus →
// statusFlipStartsTurn), as does the transcript sync, so it already IS "the
// hook reported a new working turn" — verifyTmuxSubmitAfterPaste reads it
// rather than keeping a second copy of the same fact (ct-49539).
export function turnStartedAtFor(sessionId: string): number | null {
  return turnStartedAt.get(sessionId) ?? null;
}

// The newest turn-starting message in a synced batch: a user turn that is not a
// tool_result reply (those ride INSIDE a turn — a permissioned tool finishing,
// an AskUserQuestion answer). Meta/system entries never reach ParsedMessage.
export function latestTurnStartTs(
  messages: Array<{ role: string; timestamp: number; toolResults?: unknown[] }>,
): number | null {
  let latest: number | null = null;
  for (const m of messages) {
    if (m.role !== "user") continue;
    if (m.toolResults && m.toolResults.length > 0) continue;
    if (
      typeof m.timestamp === "number" &&
      (latest === null || m.timestamp > latest)
    )
      latest = m.timestamp;
  }
  return latest;
}

// Whether a status transition is evidence of a NEW turn. Settled → active
// counts — except off a declared "dormant"/"done", where hook activity is
// routinely self-generated (a workflow subagent's tool calls, a Stop-hook
// continuation) and the genuine wake announces itself as a delivered user
// turn (markTurnStarted) anyway.
export function statusFlipStartsTurn(
  prevStatus: AgentStatus | undefined,
  status: AgentStatus,
): boolean {
  if (!ACTIVE_AGENT_STATUSES.has(status)) return false;
  if (prevStatus && ACTIVE_AGENT_STATUSES.has(prevStatus)) return false;
  if (prevStatus && DECLARED_VERDICT_STATUSES.has(prevStatus)) return false;
  return true;
}
const lastHeartbeatLogged = new Map<string, HeartbeatLogEntry>();
const PERMISSION_MODES: ReadonlySet<string> = new Set([
  "default",
  "plan",
  "acceptEdits",
  "bypassPermissions",
  "dontAsk",
  "auto",
]);
// Claude Code paints the active permission mode in its composer footer
// ("⏵⏵ bypass permissions on (shift+tab to cycle)", "⏸ plan mode on",
// "⏸ manual mode on"). Which mode a shift+tab lands on is the TUI's own
// business: the order changed when auto mode arrived (2.1.x walks bypass →
// auto → manual → accept edits → plan), bypass is only in the cycle when the
// launch enabled it, and auto only where the account has it. So nothing here
// predicts a press; the footer is read back instead.
const PERMISSION_MODE_FOOTER: ReadonlyArray<readonly [RegExp, PermissionMode]> =
  [
    [/bypass permissions on/i, "bypassPermissions"],
    [/auto mode on/i, "auto"],
    [/accept edits on/i, "acceptEdits"],
    [/plan mode on/i, "plan"],
    [/manual mode on/i, "default"],
  ];
// The mode named in the pane's footer, or undefined when no mode line is
// painted (a fresh default-mode session shows none). Scans bottom-up so a
// footer scrolled into history never wins over the live one.
export function parsePermissionModeFooter(
  pane: string,
): PermissionMode | undefined {
  const lines = pane.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    for (const [re, mode] of PERMISSION_MODE_FOOTER)
      if (re.test(lines[i])) return mode;
  }
  return undefined;
}
const PERMISSION_MODE_LABEL: Record<PermissionMode, string> = {
  default: "default",
  plan: "plan mode",
  acceptEdits: "accept edits",
  bypassPermissions: "bypass permissions",
  dontAsk: "don't ask",
  auto: "auto mode",
};
// Press shift+tab and read where it landed. With a target, keep pressing until
// the footer names it; a full lap back to the starting mode means this launch
// does not offer the target, so stop there rather than leave the session on a
// random mode. A press the footer never reflects (a dialog has the keyboard)
// is reported, not retried.
export async function stepPermissionMode(
  io: PermissionModeIo,
  target?: PermissionMode,
  opts?: { settleMs?: number; pollMs?: number },
): Promise<PermissionModeStep> {
  const settleMs = opts?.settleMs ?? 1500;
  const pollMs = opts?.pollMs ?? 100;
  const sleep =
    io.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const start = (await io.readMode()) ?? "default";
  if (target && start === target) return { mode: start, presses: 0 };
  let before = start;
  const maxPresses = target ? PERMISSION_MODE_FOOTER.length + 1 : 1;
  for (let presses = 1; presses <= maxPresses; presses++) {
    await io.press();
    let after: PermissionMode | undefined;
    const deadline = Date.now() + settleMs;
    for (;;) {
      after = await io.readMode();
      if (after !== undefined && after !== before) break;
      if (Date.now() >= deadline) break;
      await sleep(pollMs);
    }
    if (after === undefined || after === before) {
      return {
        error:
          "The session did not change mode; a dialog may have the keyboard",
      };
    }
    if (!target || after === target) return { mode: after, presses };
    if (after === start)
      return {
        error: `${PERMISSION_MODE_LABEL[target]} is not in this session's shift+tab cycle`,
      };
    before = after;
  }
  return {
    error: `${PERMISSION_MODE_LABEL[target!]} not reached after ${maxPresses} presses`,
  };
}
// The wire form of the record above. The hook builds ONE dict of extras,
// urlencodes it for the push and writes the same dict to the fallback file, so
// both transports deliver the extras as strings. Coercing them in one place
// keeps every reader (the HTTP handler, the watcher, the boot replay) honest.
type HookStatusWire = Omit<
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
type AppServerThreadStatus = { type?: string; activeFlags?: string[] };
/** The status codecast last published for a session, else the last one a hook
 *  reported. */
function currentAgentStatus(sessionId: string): AgentStatus | undefined {
  return (
    lastSentAgentStatus.get(sessionId) ?? lastHookStatus.get(sessionId)?.status
  );
}
// Last synthetic-prompt uuid emitted per session. The heartbeat clears the pending
// guard whenever the pane momentarily stops showing a menu, so a resumed session that
// re-renders the same blocking menu would otherwise re-emit (and re-surface, since the
// card carries timestamp:now) the identical prompt over and over. Suppress that here;
// it's cleared on answer delivery so a genuine re-ask of the same question re-emits.
const lastEmittedSyntheticPrompt = new Map<string, string>();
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
const closedSyntheticPrompts = new Map<string, number>();
// Exported for tests (daemon.synthetic-prompt-close.test.ts) — the closure
// lifecycle is otherwise only reachable through live tmux scrapes.
export const syntheticPromptTestSeam = {
  lastEmittedSyntheticPrompt,
  closedSyntheticPrompts,
};
const AGENT_STATUS_DIR = path.join(CONFIG_DIR, "agent-status");
// The id check for any path built inside AGENT_STATUS_DIR lives in
// statusSpool.ts; re-exported for the test that covers the traversal shapes.
export { isSafeStatusSessionId };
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
function knownAgentStatus(sessionId: string): AgentStatus | undefined {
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
function queueAgentStatusWrite(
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
const hookStatusGate = new HookStatusGate<HookStatusData>((sessionId, data) => {
  queueAgentStatusWrite(sessionId, () => data);
  queueAgentStatusSpoolAppend(sessionId, data);
});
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
function admitHookPost(sessionId: string, data: HookStatusData): boolean {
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
      : { handStartedAt: handStartedAt(registryRegistrationFor(sessionId)) }),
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
const ASK_INPUT_DIR = path.join(CONFIG_DIR, "ask-input");
const skillsSyncedConversations = new Set<string>();

async function clearConversationResumeState(
  conversationId: string | undefined,
  sessionId: string | undefined,
): Promise<void> {
  if (sessionId) {
    resumeFatalReasons.delete(sessionId);
    repairAttempts.delete(sessionId);
  }
  if (!conversationId) return;
  conversationResumeFailures.delete(conversationId);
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

function syncSkillsForConversation(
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
function sendAgentStatus(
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
  if (isSupersededAppServerSession(sessionId, conversationId)) return;
  if (!presumed) keystrokeInference.cancel(sessionId);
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
  void serializeSessionStatus(
    sessionId,
    async () => {
      if (status === "hibernated" && !hibernatedSessions.has(sessionId))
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
function pendingOpenTasksChanged(sessionId: string): boolean {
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
const SETTLE_STATUSES_WITH_TASKS: ReadonlySet<string> = new Set([
  "idle",
  "waiting",
  "dormant",
  "done",
]);

// --- HTTP Hook Server ---
// Provides a push endpoint for agent status events at localhost:{port}/hook/status.
// The hook script (codecast-status.sh) sends events here via curl for instant delivery.
// The file-based chokidar watcher on ~/.codecast/agent-status/ remains as a fallback
// when the HTTP server is unreachable (e.g. daemon restart, port contention).
//
// Permission flow via HTTP: when status=permission_blocked arrives, handleStatusData
// processes it identically to the file path. The filePath parameter is only used for
// unlinkSync on "stopped" events; the session file index (claudeTranscriptFor) locates
// the JSONL by sessionId, so permission handling works without a filePath.

let hookServer: http.Server | null = null;
let hookServerPort = 0;
// Secret for the integrated terminal. The web fetches it through the
// authenticated get_terminal_endpoint daemon command, then presents it on the
// loopback WebSocket. An unauthenticated socket that spawns shells would be
// remote code execution for any page the user visits. The daemon keeps this
// token on disk (loopbackIdentity.ts) so a restart does not invalidate an open
// panel; `cast daemon rotate-token` replaces it. Being on disk makes it state
// rather than a module constant: read it through terminalToken().
let loopbackIdentity: LoopbackIdentity | null = null;
// Empty until the identity loads at the top of startHookServer. Nothing can
// authenticate against an empty value: terminalServer.ts refuses an empty
// configured token outright, because a constant-time compare of two
// zero-length buffers reports a match.
function terminalToken(): string {
  return loopbackIdentity?.token ?? "";
}

// The hook routes carry their own secret, separate from the loopback bearer
// above: a hook needs to report status, never to spawn a shell or write the
// vault, and its token sits in a script every agent on the machine executes.
// Loaded at the top of startHookServer. See hookIdentity.ts for the file and
// hookAdmission.ts for how a script installed before this shipped is upgraded.
let hookToken = "";
let legacyHookGrace: { allowed(): boolean } | null = null;
const hookRefusalsLogged = new Map<string, number>();
const HOOK_REFUSAL_LOG_EVERY_MS = 10 * 60 * 1000;

/** Admission for one request on a hook route. The routes call this before they
 *  read a single parameter, so a refused request cannot reach any effect. */
function admitHookIngress(req: http.IncomingMessage): HookAdmission {
  return admitHookRequest(req.headers, {
    token: hookToken,
    legacyAllowed: () => legacyHookGrace?.allowed() ?? false,
  });
}

/** Refuse a hook request: 401, no body worth parsing, nothing written. Logged
 *  at most once per reason per ten minutes, because a process posting without
 *  the token will keep posting. */
function refuseHookIngress(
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
// Resolves with the real port the moment the server is listening. Anything
// that would otherwise answer port 0 waits on this instead. Never rejected,
// so an unresolved promise in a test that imports daemon.ts stays inert.
let resolveHookListening: (port: number) => void = () => {};
const hookListening = new Promise<number>((resolve) => {
  resolveHookListening = resolve;
});
let terminalServerHandle: { close(): void } | null = null;
let vaultServerHandle: { close(): void } | null = null;
let watchServerHandle: { close(): void } | null = null;
let vaultMirror: VaultMirror | null = null;

function terminalServerOptions(): TerminalServerOptions {
  return { token: terminalToken(), log, onInput: observePaneInput };
}

// The vault routes ride the same loopback server and the same persisted token;
// they only additionally need to know where the vault registry lives.
function vaultServerOptions(): VaultServerOptions {
  return { ...terminalServerOptions(), configDir: CONFIG_DIR };
}

// Remote mirror pusher. Opt-in per vault and off by default, so on a machine
// where nobody ran `cast vault mirror --on` this starts, finds nothing, and
// costs nothing. It subscribes to the SAME watch hub the browser uses rather
// than opening a second watcher on the same tree.
function startVaultMirror(): void {
  const siteUrl = getSiteUrl();
  const token = getAuthToken();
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
function readHookBody(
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
    agentType: detectSessionAgentType,
    liveTarget: async (sessionId) => {
      const live = await resolveLiveTmuxTarget(
        readConversationCache()[sessionId],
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
        !validateTmuxTarget(tmuxSession) ||
        !isCodecastCreatedTmuxName(tmuxSession)
      )
        return `tmux ${tmuxSession} was not created by codecast; not killing it`;
      // A session's own tmux server dies whole (kill-server), so anything else codecast runs on it dies too.
      const { server } = await tmuxSessionReapPlan(tmuxSession);
      if (!server) return null;
      const { stdout } = await tmuxExec(
        ["-L", server, "list-sessions", "-F", "#{session_name}"],
        { timeout: 3000, killSignal: "SIGKILL" },
      ).catch(() => ({ stdout: "" }));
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
      const cwd = await resolveResumeCwdOrRefuse({
        recordedCwd: extractCwd(jsonlContent) || undefined,
        conversationId: readConversationCache()[sessionId],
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
      sessionProcessService().clearCachedSessionSync(sessionId);
      sessionProcessCache.delete(sessionId);
      // The kill ends the tmux copy's hold on the login; the herdr copy takes it over from here, and the
      // process scan (unstampedClaudeHolders) keeps counting it once it runs.
      markClaudeSessionLive(herdrPaneName(sessionId));
      await killTmuxSessionAndTree(tmuxSession, "herd take");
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
        config: readConfig(),
        conversationId: readConversationCache()[sessionId],
        keychain: true,
      });
      const sync = syncServiceRef;
      if (!sync) throw new Error("The approval policy needs a connection.");
      const { prepareTerminalApproval } =
        await import("./execution/approval-launch.js");
      const approval = await prepareTerminalApproval(sync, {
        agent: "claude",
        cwd,
        providerSession: built.resumeId,
        conversationId: readConversationCache()[sessionId],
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
              note: `note: runs on your keychain login (was ${was}); it won't follow cast account switches`,
            }
          : {}),
      };
    },
    launch: async (req, launch) => {
      const release = await accountLifecycleGate.acquireResume("claude");
      try {
        const paneId = await openHerdrTab(req.socketPath, req.workspaceId, {
          ...launch,
          line: typedLaunchLine(launch.line),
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
          const proc = await findSessionProcess(sessionId, "claude");
          if (proc?.termProgram === "herdr") {
            void syncServiceRef?.registerManagedSession(
              sessionId,
              proc.pid,
              undefined,
              readConversationCache()[sessionId],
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

function startHookServer(): http.Server {
  // Reading the saved port and token is the first thing boot does with the
  // config dir. It is one small file read in another module, which is what
  // keeps it off the loop budget guard's list of forbidden calls here.
  loopbackIdentity = loadOrCreateIdentity(CONFIG_DIR);
  // Same one small file read: the hook routes' secret, and the reading of the
  // installed scripts that decides whether a tokenless hook is still believed.
  hookToken = loadOrCreateHookToken(CONFIG_DIR);
  legacyHookGrace = createLegacyHookGrace({
    home: process.env.HOME || "",
    log,
  });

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
      const sync = syncServiceRef;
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

    // A `cast vault` read about to hand out a value: take the Vault's current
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

    // `cast herd take` from a herdr pane. It kills an agent, so it takes the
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

  startTerminalMaintenance(tmuxExec, log);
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
    identity: loopbackIdentity,
    log,
    warn: (m) => logWarn(m),
  })
    .then((port) => {
      hookServerPort = port;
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

function stopHookServer(): void {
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
  if (hookServer) {
    hookServer.close();
    hookServer = null;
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
// Sessions with a permission dialog on screen, opened by a PermissionRequest and
// held until a non-blocked status arrives. The Notifications Claude Code sends while
// the dialog waits carry no tool name, so without this they read as bypass phantoms.
// See classifyBypassBlock.
const openPermissionDialogs = new Set<string>();
// Sessions currently blocked on an AskUserQuestion. A PreToolUse AskUserQuestion hook
// is the one timely, reliable signal that the agent is waiting for input: Claude Code
// buffers the tool_use so the JSONL stays empty until answered, and a raw-iTerm
// (non-tmux) session has no pane to scrape. The follow-up Notification events that
// arrive during the wait are context-free (no tool name) and look identical to a
// phantom bypass auto-approve, so without this memory they downgrade the honest
// permission_blocked status back to "working" — leaving the web showing "working/stuck"
// for the entire wait. We hold the block until a non-blocked status arrives (the answer
// landed and the agent moved on). See classifyBypassBlock.
const awaitingAskUserQuestion = new Set<string>();
const preAskUserQuestionStatus = new Map<string, AgentStatus>();

let lastWatcherEventTime = Date.now();

// Wired up once startDaemon has built config + caches + the watcher. The event-loop
// monitor (which starts before those exist) calls wakeRecoveryHandler on a detected
// wake; reconciliation calls pushUnsyncedFilesHandler after it rewinds positions.
// Both drive a real byte-pushing sweep that does NOT depend on the file watcher —
// the watcher's FSEvents stream can go silent across a sleep without erroring.
let wakeRecoveryHandler: (() => void) | null = null;
let pushUnsyncedFilesHandler: ((reason: string) => Promise<void>) | null = null;

const HEALTH_REPORT_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

// The one write that repoints conversations.session_id at the live session
// uuid. It historically fired once, fire-and-forget, at link/resume time — and
// a lost call permanently stranded the conversation on its spawn-time stub id:
// every session-bound `cast` write from the agent then failed "Conversation
// not found" while message sync (keyed by conversation _id) stayed healthy, so
// nothing surfaced the break (union-mobile fleet, 2026-08-29). Ride the durable
// retry queue instead: never rejects, so callers may await it or drop it.
// A cwd that git says is outside any repo is reported as such, so the server
// drops the git_root a web-started stub guessed from the chosen folder.
async function pushSessionIdBinding(
  conversationId: string,
  sessionId: string,
  projectPath?: string,
  gitRoot?: string,
  gitRemoteUrl?: string,
): Promise<void> {
  const notARepo =
    !gitRoot && !!projectPath && (await isOutsideGitRepo(projectPath));
  try {
    await syncServiceRef?.updateSessionId(
      conversationId,
      sessionId,
      projectPath,
      gitRoot,
      gitRemoteUrl,
      notARepo,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log(
      `updateSessionId failed for ${conversationId.slice(0, 12)} <- ${sessionId.slice(0, 8)}: ${msg}; queuing for retry`,
      "warn",
    );
    retryQueueRef?.add(
      "updateSessionId",
      {
        conversationId,
        sessionId,
        projectPath,
        gitRoot,
        gitRemoteUrl,
        notARepo,
      },
      msg,
    );
  }
}

function logLifecycle(event: string, details?: string): void {
  const message = details
    ? `[LIFECYCLE] ${event}: ${details}`
    : `[LIFECYCLE] ${event}`;
  log(message, "info");
  enqueueRemoteLog({
    level: "info",
    message,
    metadata: { error_code: event },
    timestamp: Date.now(),
  });
}

// On macOS, RSS counts clean file-backed and already-freed-but-still-mapped
// pages (bun's allocator returns memory as clean pages that stay in RSS), so it
// overstates real use badly — 1.34GB RSS was 119MB phys_footprint on 2026-08-15.
// The kernel's phys_footprint is the honest number but isn't reachable from JS;
// `footprint` is (slow, ~seconds), so we only shell out to it when RSS crosses
// the warn threshold — turning a would-be false alarm into a real measurement.
export function parseFootprintMb(out: string): number | null {
  const m = out.match(/phys_footprint:\s+([\d.]+)\s*([KMG])B/);
  if (!m) return null;
  const v = parseFloat(m[1]);
  return Math.round(m[2] === "G" ? v * 1024 : m[2] === "K" ? v / 1024 : v);
}
async function readPhysFootprintMb(): Promise<number | null> {
  if (process.platform !== "darwin") return null;
  try {
    const { stdout } = await _execFileAsync(
      "footprint",
      [String(process.pid)],
      { timeout: 15_000 },
    );
    return parseFootprintMb(stdout);
  } catch {
    return null;
  }
}

// Async: the fd count and its lsof fallback run on the 5 minute health tick,
// and a sync lsof under load held the loop for its whole 5s budget. The two
// primitives are injectable so the lsof branch (never taken where /dev/fd
// exists) is testable.
export type SystemMetricsIO = {
  readdir: (dir: string) => Promise<string[]>;
  execFile: (
    cmd: string,
    args: string[],
    opts: { timeout: number; maxBuffer: number },
  ) => Promise<{ stdout: string }>;
};
const defaultSystemMetricsIO: SystemMetricsIO = {
  readdir: (dir) => fs.promises.readdir(dir),
  execFile: (cmd, args, opts) => _execFileAsync(cmd, args, opts),
};
export async function getSystemMetrics(
  io: SystemMetricsIO = defaultSystemMetricsIO,
): Promise<{
  rss_mb: number;
  heap_mb: number;
  heap_total_mb: number;
  ext_mb: number;
  uptime_min: number;
  fds: number;
  cpu_user_ms: number;
  cpu_system_ms: number;
}> {
  const mem = process.memoryUsage();
  const cpu = process.cpuUsage();
  let fds = 0;
  try {
    fds = (await io.readdir(`/dev/fd`)).length;
  } catch {
    try {
      // The full listing, not a count: node's default 1MB buffer overflows
      // near 10k open files, which is the case the fd warning exists for.
      const { stdout } = await io.execFile(
        "lsof",
        ["-p", String(process.pid)],
        { timeout: 5000, maxBuffer: 16 * 1024 * 1024 },
      );
      fds = stdout.split("\n").filter(Boolean).length;
    } catch {}
  }
  return {
    rss_mb: Math.round(mem.rss / 1024 / 1024),
    heap_mb: Math.round(mem.heapUsed / 1024 / 1024),
    heap_total_mb: Math.round(mem.heapTotal / 1024 / 1024),
    // Buffers/ArrayBuffers/other off-heap allocations bun tracks — where a
    // whole-file read shows up. Small heap + big ext = transient file churn.
    ext_mb: Math.round((mem.external + mem.arrayBuffers) / 1024 / 1024),
    uptime_min: Math.round(process.uptime() / 60),
    fds,
    cpu_user_ms: Math.round(cpu.user / 1000),
    cpu_system_ms: Math.round(cpu.system / 1000),
  };
}

const FD_WARN_THRESHOLD = 5000;
const RSS_WARN_THRESHOLD_MB = 1500;

async function logHealthSummary(): Promise<void> {
  const now = Date.now();
  const periodMinutes = Math.round((now - syncStats.lastReportTime) / 60000);
  const sessionsCount = syncStats.sessionsActive.size;
  const metrics = await getSystemMetrics();

  const metricStr = `rss=${metrics.rss_mb}MB heap=${metrics.heap_mb}/${metrics.heap_total_mb}MB ext=${metrics.ext_mb}MB fds=${metrics.fds} cpu=${metrics.cpu_user_ms}+${metrics.cpu_system_ms}ms uptime=${metrics.uptime_min}min`;
  const syncStr = `${syncStats.messagesSynced}msgs ${syncStats.conversationsCreated}convos ${sessionsCount}sessions ${syncStats.errors}errs`;
  const summary = `Health: ${syncStr} | ${metricStr} (${periodMinutes}min)`;

  log(summary, "info");

  enqueueRemoteLog({
    level: "info",
    message: summary,
    metadata: {
      error_code:
        syncStats.errors > 0 ? `${syncStats.errors} errors` : undefined,
    },
    timestamp: now,
  });

  if (metrics.fds > FD_WARN_THRESHOLD) {
    const msg = `HIGH FD COUNT: ${metrics.fds} open file descriptors (threshold: ${FD_WARN_THRESHOLD})`;
    logWarn(msg);
    sendLogImmediate("warn", msg, { error_code: "high_fd_count" });
  }

  if (metrics.rss_mb > RSS_WARN_THRESHOLD_MB) {
    // RSS over the line is a prompt to MEASURE, not a verdict (see
    // readPhysFootprintMb). Only warn on the real footprint; if we can't
    // read it, fall back to the RSS warning so the signal is never silently lost.
    const footprintMb = await readPhysFootprintMb();
    if (footprintMb === null) {
      const msg = `HIGH MEMORY: ${metrics.rss_mb}MB RSS (threshold: ${RSS_WARN_THRESHOLD_MB}MB; footprint unavailable)`;
      logWarn(msg);
      sendLogImmediate("warn", msg, { error_code: "high_memory" });
    } else if (footprintMb > RSS_WARN_THRESHOLD_MB) {
      const msg = `HIGH MEMORY: ${footprintMb}MB phys_footprint (rss=${metrics.rss_mb}MB, threshold: ${RSS_WARN_THRESHOLD_MB}MB)`;
      logWarn(msg);
      sendLogImmediate("warn", msg, { error_code: "high_memory" });
    } else {
      log(
        `Memory: rss=${metrics.rss_mb}MB over threshold but phys_footprint=${footprintMb}MB — clean/reclaimable pages, not real pressure`,
      );
    }
  }

  syncStats.messagesSynced = 0;
  syncStats.conversationsCreated = 0;
  syncStats.sessionsActive.clear();
  syncStats.errors = 0;
  syncStats.warnings = 0;
  syncStats.lastReportTime = now;
}

function isAutostartEnabled(): boolean {
  const home = process.env.HOME || "";
  if (platform === "darwin") {
    const plistPath = path.join(
      home,
      "Library",
      "LaunchAgents",
      "sh.codecast.daemon.plist",
    );
    return fs.existsSync(plistPath);
  } else if (platform === "linux") {
    const servicePath = path.join(
      home,
      ".config",
      "systemd",
      "user",
      "codecast.service",
    );
    return fs.existsSync(servicePath);
  }
  return false;
}

// `cast cloud start` children in flight, by conversation. The poll, the
// heartbeat and the subscription each run their own command batch, so two
// cloud_spawns for one row (a re-park after the first child's poll TTL
// lapsed) would otherwise prepare the same host concurrently — both
// refreshing its main checkout, both acquiring a worktree. The later one
// waits its turn; the placement token then tells it whether it still applies.
const cloudSpawnInFlight = new Map<string, Promise<unknown>>();

// A command this daemon has already taken off the queue. Two sets because the
// three delivery paths were built separately; both are module scope so the
// claim can UNDO the marking when another daemon wins the command, and a
// lapsed lease can then come back to us.
const processedPollCommandIds = new Set<string>();
const processedCommandIds = new Set<string>();
const copyShutdown = new AbortController();

/** Forget a command so a later offer of it is honoured. Called when a claim is
 *  refused: the winner may die before executing, and the lease then lapses. */
function forgetProcessedCommand(commandId: string): void {
  processedPollCommandIds.delete(commandId);
  processedCommandIds.delete(commandId);
}

/** Hand back every lease this process still holds. Bounded hard: it runs on
 *  the way out, where the whole shutdown has to fit under the caller's kill
 *  deadline. */
async function releaseHeldCommandClaims(
  config: Config,
  budgetMs = 1_500,
): Promise<number> {
  copyShutdown.abort();
  abortCopies();
  await settleCopyRuns(budgetMs);
  return releaseHeldClaims(config, budgetMs);
}

const pendingAgentSwitches = new Map<string, string>();
const pendingSessionStarts = new Map<string, string>();

export function agentSwitchConversationId(command: {
  command: string;
  args?: string;
}): string | undefined {
  return sessionStartConversationId(command, true);
}

export function sessionStartConversationId(
  command: { command: string; args?: string },
  switchOnly = false,
): string | undefined {
  if (
    (command.command !== "resume_session" &&
      (switchOnly || command.command !== "start_session")) ||
    !command.args
  )
    return undefined;
  try {
    const parsed = JSON.parse(command.args);
    return (!switchOnly || parsed?.switch_agent === true) &&
      typeof parsed?.conversation_id === "string"
      ? parsed.conversation_id
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Commands that wait on a provider (a cloud agent's Create PR waits up to a
 * minute for the pull request): each reports its own result, and the commands
 * queued behind it (an Escape) do not wait.
 */
// A backend switch waits on a turn's wind-down and an SDK host's start (minutes at worst); a kill
// queued behind it must still run, and cancels it.
const DETACHED_COMMANDS: ReadonlySet<string> = new Set([
  "cloud_agent_action",
  "switch_claude_backend",
  "export_folder",
  "export_session",
  "move_files",
]);

/** Run one delivery batch: drop what this daemon already handled, claim the
 *  whole batch in one round trip, then execute in order. Shared by the three
 *  paths a command arrives on (the subscription, the 10s poll, the heartbeat
 *  response), which differed only in their log line. */
export async function executeCommandBatch(
  cmds: Array<{ id: string; command: string; args?: string }>,
  config: Config,
  source: string,
): Promise<void> {
  const fresh = cmds.filter(
    (c) => !processedCommandIds.has(c.id) && !processedPollCommandIds.has(c.id),
  );
  if (fresh.length === 0) return;
  for (const cmd of fresh) {
    processedCommandIds.add(cmd.id);
    processedPollCommandIds.add(cmd.id);
  }
  const switches = fresh.flatMap((cmd) => {
    const conversationId = agentSwitchConversationId(cmd);
    return conversationId ? [{ conversationId, commandId: cmd.id }] : [];
  });
  for (const { conversationId, commandId } of switches) {
    pendingAgentSwitches.set(conversationId, commandId);
  }
  const starts = fresh.flatMap((cmd) => {
    const conversationId = sessionStartConversationId(cmd);
    return conversationId ? [{ conversationId, commandId: cmd.id }] : [];
  });
  for (const { conversationId, commandId } of starts)
    pendingSessionStarts.set(conversationId, commandId);
  const siteUrl = resolveSiteUrl(config);
  if (siteUrl && config.auth_token)
    primeCommandClaims(
      fresh.map((c) => c.id),
      siteUrl,
      config.auth_token,
    );
  try {
    for (const cmd of fresh) {
      log(
        `[${source}] Executing command: ${cmd.command} (${cmd.id})${commandLogContext(cmd.args)}`,
      );
      const run = executeRemoteCommand(
        daemonCommandDeps,
        cmd.id,
        cmd.command,
        config,
        cmd.args,
      );
      if (DETACHED_COMMANDS.has(cmd.command))
        void run.catch((err) =>
          log(
            `[${source}] ${cmd.command} (${cmd.id}) failed: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      else await run;
    }
  } finally {
    for (const { conversationId, commandId } of starts) {
      if (pendingSessionStarts.get(conversationId) === commandId)
        pendingSessionStarts.delete(conversationId);
    }
    for (const { conversationId, commandId } of switches) {
      if (pendingAgentSwitches.get(conversationId) === commandId) {
        pendingAgentSwitches.delete(conversationId);
      }
    }
  }
}

let daemonCommandPollInFlight = false;

// The outage clock feeds self-heal, which restarts the daemon. A failure it
// counts must be visible in the log: on 2026-09-15 the poll failed silently for
// 415s straight after a boot while every full heartbeat succeeded, and the
// restart it triggered was the outage.
let lastPollFailureLogAt = 0;
function notePollFailure(reason: string): void {
  backendOutage.markFailure();
  const now = Date.now();
  if (now - lastPollFailureLogAt < 60_000) return;
  lastPollFailureLogAt = now;
  log(`[POLL] heartbeat poll failed: ${reason}`);
}

async function pollDaemonCommands(): Promise<void> {
  if (daemonCommandPollInFlight) return;
  const config = readConfig();
  if (!config?.auth_token || !config?.convex_url) return;
  daemonCommandPollInFlight = true;
  let data: { commands?: Parameters<typeof executeCommandBatch>[0] };
  try {
    const siteUrl = resolveSiteUrl(config);
    // Body first, timer second: this poll feeds the outage clock, so a slow
    // sync-health read must never count as a backend failure (see sendHeartbeat).
    const body = JSON.stringify({
      api_token: config.auth_token,
      version: daemonVersion || "unknown",
      platform,
      pid: process.pid,
      autostart_enabled: isAutostartEnabled(),
      has_tmux: hasTmux(),
      // Identify the device on this path too: it hits the same heartbeat
      // mutation as sendHeartbeat, and a device-less beat is a legacy writer
      // there (per-machine user fields, command visibility). Label rides
      // along (cached, no I/O) so this beat never reads as label-less.
      device_id: deviceId(),
      device_label: deviceLabel(),
      boot_id: BOOT_ID,
      ...(await syncHealthFields()),
    });
    const response = await fetch(`${siteUrl}/cli/heartbeat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(15_000),
      body,
    });
    if (!response.ok) {
      notePollFailure(`HTTP ${response.status}`);
      return;
    }
    data = await response.json();
  } catch (err) {
    notePollFailure(err instanceof Error ? err.message : String(err));
    return;
  } finally {
    daemonCommandPollInFlight = false;
  }
  const downFor = backendOutage.markSuccess();
  if (downFor > 0) {
    if (downFor > STUCK_CONNECTION_THRESHOLD_MS) {
      const state = readDaemonState();
      const lastHeal = state.lastSelfHealRestart || 0;
      if (Date.now() - lastHeal > SELF_HEAL_COOLDOWN_MS) {
        const downSec = Math.round(downFor / 1000);
        logLifecycle(
          "self_heal_restart",
          `Backend recovered after ${downSec}s down, restarting`,
        );
        sendLogImmediate(
          "warn",
          `[LIFECYCLE] self_heal_restart: backend recovered after ${downSec}s down`,
          { error_code: "self_heal_restart" },
        );
        saveDaemonState({ lastSelfHealRestart: Date.now() });
        flushRemoteLogs()
          .then(() => restartDaemonProcess("backend recovered after outage"))
          .catch(() => restartDaemonProcess("backend recovered after outage"));
        return;
      }
    }
  }
  if (data.commands && data.commands.length > 0) {
    log(
      `[POLL] Received ${data.commands.length} command(s): ${data.commands.map((c: any) => c.command).join(", ")}`,
    );
    await executeCommandBatch(data.commands, config, "POLL");
  }
}

// Project roots for the heartbeat: first-level children of the conventional
// project parent dirs ("src", "dev", "projects", "repos", "code"), the agent
// home dirs, and any project a session was started in (enumerateLocalRootsAsync).
// The heartbeat asks every 30s and answers from a snapshot that a background
// walk refreshes. Nothing here stats on the event loop: a dozen synchronous
// directory stats cost 6 to 11 seconds of frozen loop under filesystem load
// (2026-09-15, fseventsd saturated), and they ran inside the heartbeat body
// after its abort timer had started, so every beat timed out and the outage
// clock restarted a healthy daemon.
let localRootsSnapshot: { home: string; data: string[]; at: number } | null =
  null;
let localRootsGeneration = 0;
let localRootsRefresh: { home: string; promise: Promise<void> } | null = null;
export function refreshLocalProjectRoots(): Promise<void> {
  const home = process.env.HOME || "";
  if (localRootsRefresh?.home === home) return localRootsRefresh.promise;
  const generation = ++localRootsGeneration;
  // The folders the person chose to sync are their projects on every machine
  // that has them, wherever under home they sit (folderOnThisMachine).
  const chosen = (
    activeConfig?.sync_mode === "selected"
      ? (activeConfig.sync_projects ?? [])
      : []
  )
    .map((f) => folderOnThisMachine(f, home))
    .filter((f) => f !== home);
  const started = [
    ...new Set(
      [...startedSessionTmux.values()]
        .map((s) => s.projectPath)
        .filter((p): p is string => !!p)
        .concat(chosen),
    ),
  ].slice(0, MAX_PROJECT_ROOTS);
  const promise = (async () => {
    let roots: string[];
    if (daemonWorkersEnabled()) {
      const rows = await collectScan({ name: "roots", home, started });
      roots = rows.map((r) => {
        if (r.type !== "root") throw new Error("invalid root observation");
        return r.path;
      });
    } else roots = await enumerateLocalRootsAsync(home, started);
    if (
      generation === localRootsGeneration &&
      home === (process.env.HOME || "")
    )
      localRootsSnapshot = { home, data: roots, at: Date.now() };
  })()
    .catch(() => {})
    .finally(() => {
      if (localRootsRefresh?.promise === promise) localRootsRefresh = null;
    });
  localRootsRefresh = { home, promise };
  return promise;
}
/**
 * The canonical path the web may read or write for `p`, or null when the
 * fence refuses it (configFence.ts). The roots are cached for the heartbeat,
 * and a project only a session started in the last few minutes names is not
 * in that cache yet, so a miss recomputes once before it is refused.
 */
/**
 * Republish a project's line profile after the app edited it, off the command
 * queue. One run per root at a time; edits landing while it runs ask for one
 * more, so a burst of edits publishes the last file once or twice, never once
 * per edit. Every edit that asked hears the outcome of the run that covered
 * it (`onDone`), which the daemon reports back on that edit's command so the
 * app knows its copy has caught up, or why it has not.
 */
const lineRepublishes = new Map<
  string,
  {
    again: boolean;
    waiting: Array<(outcome: { ok: boolean; detail?: string }) => void>;
  }
>();
function republishLineProfileSoon(
  root: string,
  onDone?: (outcome: { ok: boolean; detail?: string }) => void,
): void {
  const running = lineRepublishes.get(root);
  if (running) {
    running.again = true;
    if (onDone) running.waiting.push(onDone);
    return;
  }
  const entry = { again: false, waiting: onDone ? [onDone] : [] };
  lineRepublishes.set(root, entry);
  void (async () => {
    let outcome: { ok: boolean; detail?: string } = { ok: true };
    try {
      do {
        entry.again = false;
        const res = await runCastCommand(
          ["line", "profile", "--publish", "--json"],
          { env: { CODECAST_CWD: root }, timeoutMs: 120_000 },
        );
        outcome =
          res.code === 0
            ? { ok: true }
            : {
                ok: false,
                detail:
                  (res.stderr || res.stdout)
                    .trim()
                    .split("\n")
                    .pop()
                    ?.slice(0, 300) || `exit ${res.code}`,
              };
      } while (entry.again);
    } catch (err) {
      outcome = {
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      };
    } finally {
      lineRepublishes.delete(root);
    }
    if (!outcome.ok)
      log(
        `[CONFIG] Republish of ${root}'s line profile failed: ${outcome.detail}`,
      );
    for (const done of entry.waiting) done(outcome);
  })();
}

async function fencedTarget(
  p: string,
  kind: FenceKind,
): Promise<string | null> {
  const realTarget = fenceTargetOf(p);
  if (!realTarget) return null;
  const home = process.env.HOME || "";
  if (
    fenceAdmits(realTarget, { home, roots: computeLocalProjectRoots(), kind })
  )
    return realTarget;
  invalidateLocalProjectRoots();
  await refreshLocalProjectRoots();
  return fenceAdmits(realTarget, {
    home,
    roots: computeLocalProjectRoots(),
    kind,
  })
    ? realTarget
    : null;
}
export function computeLocalProjectRoots(): string[] {
  const home = process.env.HOME || "";
  if (
    !localRootsSnapshot ||
    localRootsSnapshot.home !== home ||
    Date.now() - localRootsSnapshot.at > 30_000
  )
    void refreshLocalProjectRoots();
  return localRootsSnapshot?.home === home ? localRootsSnapshot.data : [];
}
function projectRootsHeartbeatFields(): { local_project_roots?: string[] } {
  const roots = computeLocalProjectRoots();
  return localRootsSnapshot?.home === (process.env.HOME || "")
    ? { local_project_roots: roots }
    : {};
}
export function invalidateLocalProjectRoots(): void {
  localRootsGeneration++;
  localRootsRefresh = null;
  if (localRootsSnapshot) localRootsSnapshot.at = 0;
}

// Sync-backlog fields published on every heartbeat so the web can show a
// "sync stalled" warning while the daemon is still alive (fresh heartbeat but
// data isn't flowing). Reads the live retry queue, not the persisted state
// snapshot (which only refreshes inside the retry executor).
/** The freeze numbers a heartbeat carries, rounded here rather than only in the
 * server's projection. The server rewrites the devices row whenever any
 * heartbeat field changed, and every viewer's roster re-renders with it, so a
 * raw millisecond value would churn the roster on every 30s beat while the
 * rendered number stayed the same. Exported for tests. */
export function freezeBeatFields(freeze: LoopFreezeSummary): {
  loop_freeze_ms: number;
  loop_freeze_1h_ms: number;
  loop_freeze_max_ms: number;
  loop_freeze_top: string;
} {
  return {
    loop_freeze_ms: freeze.recentMs,
    loop_freeze_1h_ms: Math.round(freeze.hourMs / 5_000) * 5_000,
    loop_freeze_max_ms: Math.round(freeze.hourMaxMs / 1_000) * 1_000,
    loop_freeze_top: freeze.top,
  };
}

async function syncHealthFields(): Promise<
  WorkerHealthFields & {
    pending_sync_count: number;
    oldest_pending_ms: number;
    pending_sync_messages: number;
    pending_sync_conversations: number;
    sync_no_progress_ms: number;
    daemon_started_at: number;
    loop_freeze_ms: number;
    loop_freeze_1h_ms: number;
    loop_freeze_max_ms: number;
    loop_freeze_top: string;
    boot_pacing_tier: BootPacingTier;
    boot_pacing_reason: string;
  }
> {
  const { readStuckSyncs } = await import("./syncHealth.js");
  const health = retryQueueRef?.getHealth(readStuckSyncs());
  return {
    ...workerHealthFields(
      daemonWorkerHealth().pool,
      daemonWorkerHealth().probe,
    ),
    pending_sync_count: health?.pending ?? 0,
    oldest_pending_ms: health?.oldestPendingMs ?? 0,
    pending_sync_messages: health?.messages ?? 0,
    pending_sync_conversations: health?.conversations ?? 0,
    sync_no_progress_ms: health?.noProgressMs ?? 0,
    // Boot time and the loop freeze budget: the web reads these as "restarted,
    // catching up" and "under load" (see LoopFreezeLedger).
    daemon_started_at: daemonStartedAt,
    ...freezeBeatFields(loopFreezes.summary()),
    // How hard this boot was allowed to push (bootPacing.ts).
    boot_pacing_tier: bootPacing.tier,
    boot_pacing_reason: bootPacing.reason,
  };
}

// The pane's foreground command, the tmux session name, the agent type stamp,
// and the per-session Claude account stamp — everything the gate needs to
// rebuild itself from tmux alone, including for panes a previous daemon
// started. The command comes first and the stamps last so a session name that
// contains the separator still parses. Built on call because REAP_FIELD_SEP is
// declared further down the module.
function ccGateListFormat(): string {
  return `#{pane_current_command}${REAP_FIELD_SEP}#{session_name}${REAP_FIELD_SEP}#{@codecast_agent_type}${REAP_FIELD_SEP}#{@codecast_cc_account}`;
}

/** Parse `tmux list-sessions -F ccGateListFormat()` into the claude panes.
 *  A pane sitting at a login shell holds no credential: the agent exited, or
 *  never started (a launch line mangled by an interactive shell prompt left
 *  ~100 such panes on one host, each counted as a live claude, and the gate
 *  deferred the token refresh for a week). The reaper judges the same shape
 *  with paneAgentExited, but it never kills a pane it cannot name, so the gate
 *  must judge liveness itself. A tmux too old to expand `#{@opt}` hands the
 *  placeholder back verbatim and an unset option expands to nothing; both read
 *  as "not stamped", so such a row is skipped rather than misattributed to the
 *  keychain login. */
export function parseLiveClaudeSessions(stdout: string): LiveClaudeSession[] {
  const out: LiveClaudeSession[] = [];
  for (const row of stdout.split("\n")) {
    const parts = row.split(REAP_FIELD_SEP);
    if (parts.length < 4) continue;
    const expanded = (v: string) => (v.includes("#{") ? "" : v.trim());
    const command = expanded(parts.shift()!).replace(/^-/, "");
    if (EXITED_AGENT_SHELLS.has(command)) continue;
    const account = expanded(parts.pop()!);
    const agentType = expanded(parts.pop()!);
    const name = parts.join(REAP_FIELD_SEP).trim();
    if (!name || agentType !== "claude") continue;
    out.push({ id: name, ...(account ? { account } : {}) });
  }
  return out;
}

/** Reconcile the gate against the live tmux pane list.
 *
 *  A tmux that could not be reached is not evidence of an empty machine, so the
 *  gate is left as it stands — except when tmux says it has no server at all,
 *  which IS that evidence and is what opens the gate after a reboot. */
//
//  A claude started by hand holds the keychain login without any stamp, so the
//  process table is read too (unstampedClaudeHolders). A `ps` that failed is
//  not evidence either: the hand-started holders already in the gate stay.
async function reconcileLiveClaudeGate(): Promise<void> {
  let stdout: string;
  try {
    ({ stdout } = await tmuxExec(
      [
        "list-panes",
        "-a",
        "-F",
        `#{pane_pid}${REAP_FIELD_SEP}${ccGateListFormat()}`,
      ],
      { timeout: 5000 },
    ));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/no server running|no such file or directory/i.test(msg)) return;
    stdout = "";
  }
  const alive: LiveClaudeSession[] = [];
  const stampedPanePids = new Set<number>();
  for (const row of stdout.split("\n")) {
    const [pid, ...rest] = row.split(REAP_FIELD_SEP);
    const stamped = parseLiveClaudeSessions(rest.join(REAP_FIELD_SEP));
    if (stamped.length === 0) continue;
    stampedPanePids.add(Number(pid));
    alive.push(...stamped);
  }
  if (!isLocalOnlyDaemon()) {
    try {
      alive.push(
        ...unstampedClaudeHolders(
          await snapshotProcessTableAsync({ timeout: 5000 }),
          stampedPanePids,
        ),
      );
    } catch {
      alive.push(
        ...liveClaudeSessions().filter((s) => s.id.startsWith("pid:")),
      );
    }
  }
  reconcileLiveClaudeSessions(alive);
}

// Per-account usage snapshots: probe the OAuth usage API for the active login
// and every saved profile with a live token, cache to ~/.codecast/cc-usage.json.
// The next heartbeat picks the file change up via the payload's mtime-keyed
// cache, so the web's meters follow within a beat. Primary devices only —
// remotes have no profile inventory of their own.
const CC_USAGE_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
let ccUsageRefreshInFlight = false;

/**
 * Record the Codex account a pane just launched on.
 *
 * Three copies of one fact, each for a different reader: the tmux stamp (a
 * later daemon, or one that never launched this pane, reads it back), the local
 * registry (this daemon, across its own restart), and the conversation row (the
 * web, which has no other way to know). A pane whose account we cannot name is
 * still registered — unattributed, so the staleness check leaves it alone
 * rather than ordering a restart it cannot justify (ct-49528).
 */
async function stampCodexPaneAccount(
  agentType: string,
  tmuxSession: string,
  conversationId?: string,
): Promise<void> {
  if (agentType !== "codex") return;
  let account: string | undefined;
  try {
    account = activeCodexProfileName();
  } catch {
    /* unreadable profile store — the pane is registered unattributed */
  }
  if (account) {
    await setTmuxSessionOption(
      tmuxSession,
      "@codecast_codex_account",
      account,
    ).catch(() => {});
  }
  markCodexPaneLive(tmuxSession, { account, conversationId });
  if (conversationId) {
    syncServiceRef
      ?.recordCodexAccount(conversationId, account)
      .catch(logConvexFailure);
  }
}

/** Rebuild the Codex pane registry from the live tmux list. A tmux that could
 *  not be reached is not evidence of an empty machine, so the registry is left
 *  as it stands — except when tmux says it has no server at all, which IS that
 *  evidence and is what clears the registry after a reboot. */
async function reconcileCodexPaneRegistry(): Promise<void> {
  let stdout: string;
  try {
    ({ stdout } = await tmuxExec(
      ["list-sessions", "-F", codexPaneListFormat(REAP_FIELD_SEP)],
      { timeout: 5000 },
    ));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/no server running|no such file or directory/i.test(msg)) return;
    stdout = "";
  }
  reconcileCodexPanes(parseCodexPaneRows(stdout, REAP_FIELD_SEP));
}

// The last set reported, so a condition the user has not fixed yet does not
// reprint every five minutes for as long as the pane lives.
let lastStaleCodexNote = "";

/** Log the panes still running a previous Codex account, when that set changes.
 *  Failures are swallowed on purpose: a corrupt profile index must cost the
 *  note, never the usage refresh it runs beside. */
function noteStaleCodexPanes(): void {
  let note: string;
  try {
    note = staleCodexPanes(activeCodexProfileName())
      .map((p) => `${p.id}(${p.account})`)
      .join(", ");
  } catch {
    return;
  }
  if (note === lastStaleCodexNote) return;
  lastStaleCodexNote = note;
  if (note)
    log(
      `[ACCOUNTS] Codex pane(s) still on a previous account — restart to move them: ${note}`,
    );
}

// Codex per-account usage: enroll/refresh the active login's profile, probe
// the active account via the real ~/.codex (RPC + rollout-log model mix), then
// probe each dormant profile via its CODEX_HOME snapshot dir. Shares the
// cc-usage cadence; the heartbeat reads the cache file via its mtime-keyed
// payload. Codex logins are pushed one-way from the primary
// (remote/agentAuth.ts); a remote never probes or snapshots its copy — the
// app-server probe can refresh tokens, and a host that refreshes on a timer
// is a host that rotates the laptop's grant.
let codexUsageRefreshInFlight = false;

async function maintainCodexUsageSnapshot(
  reason: string,
  opts: { force?: boolean } = {},
): Promise<void> {
  if (isRemoteDevice()) return;
  if (codexUsageRefreshInFlight) return;
  codexUsageRefreshInFlight = true;
  try {
    // Same tick, because the two answer one question together: which account is
    // live now, and which panes are still spending a different one.
    await reconcileCodexPaneRegistry();
    noteStaleCodexPanes();
    const res = await refreshCodexUsageSnapshots(
      opts.force ? { minIntervalMs: 0 } : {},
    );
    if (res.probed.length > 0 || res.failed.length > 0) {
      const failNote = res.failed.length
        ? ` failed=${res.failed.map((f) => `${f.name}(${f.reason})`).join(",")}`
        : "";
      const backendNote = res.backend_failed.length
        ? ` backend_failed=${res.backend_failed.map((f) => `${f.name}(${f.reason})`).join(",")}`
        : "";
      log(
        `[ACCOUNTS] Codex usage refreshed for ${res.probed.length} account(s) (${reason})${failNote}${backendNote}`,
      );
    }
  } catch (err) {
    log(
      `[ACCOUNTS] Codex usage refresh failed (${reason}): ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    codexUsageRefreshInFlight = false;
  }
}

// `force` (the web's refresh button) probes every account regardless of the
// per-account throttle, and queues behind a tick already in flight instead of
// silently dropping — a click that does nothing reads as a broken button.
let ccUsageRefreshInFlightPromise: Promise<void> | null = null;
async function maintainCcUsageSnapshots(
  reason: string,
  opts: { force?: boolean } = {},
): Promise<void> {
  if (isRemoteDevice()) return;
  if (ccUsageRefreshInFlight) {
    if (!opts.force) return;
    await ccUsageRefreshInFlightPromise?.catch(() => {});
  }
  const run = maintainCcUsageSnapshotsInner(reason, opts);
  ccUsageRefreshInFlightPromise = run;
  return run;
}

async function maintainCcUsageSnapshotsInner(
  reason: string,
  opts: { force?: boolean },
): Promise<void> {
  ccUsageRefreshInFlight = true;
  try {
    // Prove whose the machine's login is while we are already talking to the
    // account API. Everything that names the active account reads this cache,
    // and a wrong name here is what let one token be saved under three
    // profiles (see the identity block in ccAccounts.ts).
    const identity = await verifyActiveIdentity();
    if (identity && identity.uuid !== readOauthAccount()?.accountUuid) {
      log(
        `[ACCOUNTS] active login is ${identity.email ?? identity.uuid} — ~/.claude.json still labels it ` +
          `${readOauthAccount()?.emailAddress ?? "unknown"}; using the verified identity`,
      );
    }
    await reconcileLiveClaudeGate();
    const { refreshUsageSnapshots } = await import("./ccUsagePoll.js");
    const res = await refreshUsageSnapshots({
      ...(opts.force ? { minIntervalMs: 0 } : {}),
      heldProfiles: liveClaudeProfiles(),
      activeHeld: hasLiveClaudeOnActiveCredential(),
    });
    if (
      res.probed.length > 0 ||
      res.failed.length > 0 ||
      res.expired.length > 0
    ) {
      const failNote = res.failed.length
        ? ` failed=${res.failed.map((f) => `${f.name}(${f.reason})`).join(",")}`
        : "";
      const rotatedNote = res.rotated.length
        ? ` rotated=${res.rotated.join(",")}`
        : "";
      const expiredNote = res.expired.length
        ? ` login-expired=${res.expired.join(",")}`
        : "";
      log(
        `[ACCOUNTS] Usage refreshed for ${res.probed.length} account(s) (${reason})${rotatedNote}${expiredNote}${failNote}`,
      );
    }
  } catch (err) {
    log(
      `[ACCOUNTS] Usage refresh failed (${reason}): ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    ccUsageRefreshInFlight = false;
  }
}

// Snapshot this machine's installed agent-feature snippets + stable mode from
// local config, keyed by canonical slug (the web never sees the slug→config-key
// mapping). Reported on every heartbeat so the Settings page mirrors what each
// device actually has — and reflects a `cast install`/`--disable` within ~30s.
function buildDeviceSettingsPayload(
  config: Config | null,
): (DeviceSnippetSettings & MachineSettingValues) | undefined {
  if (!config) return undefined;
  const snippets: Record<string, boolean> = {};
  for (const s of SNIPPET_CATALOG) {
    const v = (config as any)[s.enabledKey];
    if (typeof v === "boolean") {
      snippets[s.slug] = v;
      // Mirror under the pre-rename key so stale clients still see the flag.
      if (s.wireSlug) snippets[s.wireSlug] = v;
    }
  }
  return {
    snippets,
    stable_mode: (config as any).stable_mode ?? "off",
    stable_global: (config as any).stable_global === true,
    // The server's auto-switch loop reads this to decide whether a Codex reset
    // credit is even on the table (ct-49529). It only ever proposes: the redeem
    // handler re-reads the config before spending anything.
    codex_reset_credit_auto: config.codex_reset_credit_auto === true,
    // hooks_enabled, auto_update, session_trailer: on unless turned off.
    ...machineSettingValues(config as unknown as Record<string, unknown>),
  };
}

// Each change goes to the daemon log once, when this daemon first sees it,
// whether or not the beat that carries it lands.
let harnessLoggedThrough = 0;
function logNewHarnessChanges(changes: HarnessChange[]): void {
  for (const c of changes) {
    if (c.at <= harnessLoggedThrough) continue;
    log(`[HARNESS] ${formatHarnessChange(c)}`);
    harnessLoggedThrough = c.at;
  }
}

// The newer release this binary could update to, or null. The updater polls
// its manifest at most once per interval and caches the answer, so this is a
// file read on most beats; it runs off the beat so a slow manifest fetch never
// delays presence.
let updateAvailable: string | null = null;
let updateChecked = false;
let updateCheckInFlight = false;
async function refreshUpdateAvailable(force = false): Promise<void> {
  if (updateCheckInFlight || isDevMode()) return;
  updateCheckInFlight = true;
  try {
    updateAvailable = await checkForUpdates(force);
    updateChecked = true;
  } catch {
    // Keep the last answer; the next beat asks again.
  } finally {
    updateCheckInFlight = false;
  }
}

// One update at a time, from either the force_update command or the device
// row's request (users.daemonHeartbeat `update_request`). `at` names the
// request this run answers, so the server takes this run's outcome for that
// request only and an old failure never overwrites a newer press.
let updateRun: {
  state: "installing" | "failed";
  error?: string;
  at?: number;
} | null = null;
// The update request whose manifest check already ran (see the heartbeat).
let updateAskChecked: number | undefined;
async function runSelfUpdate(why: string, at?: number): Promise<void> {
  if (updateRun?.state === "installing") return;
  const currentVersion = daemonVersion || "unknown";
  updateRun = { state: "installing", at };
  logLifecycle("update_start", `${why} from v${currentVersion}`);
  void sendHeartbeat().catch(() => {});
  await flushRemoteLogs();
  const result = await performUpdate();
  if (result.success) {
    // The refresh this daemon's successor runs on boot rewrites the
    // harness; someone asked for this update, so its changes are
    // recorded as requested, not automatic.
    try {
      fs.writeFileSync(updateRequestedFile(), String(Date.now()), {
        mode: 0o600,
      });
    } catch {
      /* recorded as automatic */
    }
    logLifecycle(
      "update_complete",
      `Binary replaced from v${currentVersion}, restarting`,
    );
    await flushRemoteLogs();
    restartDaemonProcess(why);
    return;
  }
  updateRun = {
    state: "failed",
    error: String(result.error ?? "unknown error").slice(-500),
    at,
  };
  logLifecycle(
    "update_failed",
    `Update failed from v${currentVersion} error=${result.error}`,
  );
  await flushRemoteLogs();
  void sendHeartbeat().catch(() => {});
}

// Auto-enroll the machine's active CC login as a saved profile: after a fresh
// /login the account just appears in the web switcher, no save step. One
// attempt per account per daemon lifetime — a failure (e.g. API-key login,
// keychain hiccup) falls back to the Settings page's manual save CTA instead
// of retrying every beat. Remote devices run a pushed COPY of the primary's
// credential, so profiles are only ever saved on the primary.
const autoSaveDecidedAccounts = new Set<string>();
let profileNamesMigrated = false;
async function maybeAutoSaveAccount(): Promise<void> {
  if (isRemoteDevice()) return;
  if (!profileNamesMigrated) {
    // One-shot: profile names used to be auto-derived from the email DOMAIN
    // (claude2@almostcandid.com → almostcandid); they now come from the local
    // part (claude2). Rename still-auto-named profiles to the new form.
    profileNamesMigrated = true;
    try {
      for (const r of migrateLegacyProfileNames()) {
        log(
          `[ACCOUNTS] Renamed profile "${r.from}" → "${r.to}" (names now use the email's local part)`,
        );
      }
    } catch (err) {
      log(
        `[ACCOUNTS] Profile name migration failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  try {
    // Ride the mtime-cached payload for the per-beat check — ~/.claude.json
    // can be multi-MB, so an unconditional parse every 30s is real work.
    const payload = await getAccountsHeartbeatPayloadAsync();
    const key = payload?.active_uuid || payload?.active_email;
    if (!key || autoSaveDecidedAccounts.has(key)) return;
    if (
      payload.active_email &&
      payload.profiles.some((p) => p.email === payload.active_email)
    )
      return;
    autoSaveDecidedAccounts.add(key);
    const saved = autoSaveActiveProfile();
    if (saved) {
      log(
        `[ACCOUNTS] Auto-saved active login as profile "${saved.name}"${saved.email ? ` (${saved.email})` : ""}`,
      );
    }
  } catch (err) {
    log(
      `[ACCOUNTS] Auto-save of active login failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// Same per-beat enrollment for the Codex login: a fresh `codex login` appears
// in the inventory on the next heartbeat instead of waiting for the usage
// cycle. One attempt per account per daemon lifetime, mirroring the CC path.
// Remote devices run a pushed COPY of the primary's login (agentAuth.ts), so
// profiles are only ever saved on the primary — the same guard as
// maybeAutoSaveAccount.
const codexAutoSaveDecided = new Set<string>();
let codexProfileNamesMigrated = false;
function maybeAutoSaveCodexAccount(): void {
  if (isRemoteDevice()) return;
  if (!codexProfileNamesMigrated) {
    codexProfileNamesMigrated = true;
    try {
      for (const r of migrateLegacyCodexProfileNames()) {
        log(
          `[ACCOUNTS] Renamed Codex profile "${r.from}" → "${r.to}" (names now use the email's local part)`,
        );
      }
    } catch (err) {
      log(
        `[ACCOUNTS] Codex profile name migration failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  try {
    const payload = getCodexAccountsHeartbeatPayload();
    const key = payload?.active_uuid || payload?.active_email;
    if (!key || codexAutoSaveDecided.has(key)) return;
    codexAutoSaveDecided.add(key);
    const saved = autoSaveActiveCodexProfile();
    if (saved) {
      log(
        `[ACCOUNTS] Auto-saved active Codex login as profile "${saved.name}"${saved.email ? ` (${saved.email})` : ""}`,
      );
    }
  } catch (err) {
    log(
      `[ACCOUNTS] Auto-save of active Codex login failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// Set at boot when device-account.json names a different user than the one
// this process authenticated as. Cleared once those sessions have moved.
let pendingAccountClaimUser: string | null = null;
let accountClaimWaitLogged = false;
// A handover refused for want of proof is asked again no sooner than this.
let accountClaimRetryAt = 0;

async function claimDeviceAccountIfNeeded(): Promise<void> {
  const previous = pendingAccountClaimUser;
  if (!previous || !syncServiceRef || Date.now() < accountClaimRetryAt) return;
  let result: DeviceClaimResult;
  try {
    result = await syncServiceRef.claimDeviceAccount(
      previous,
      deviceId(),
      readDeviceAccountBearer(CONFIG_DIR),
    );
  } catch (err) {
    log(
      `[AUTH] could not move sessions off the previous account: ${err instanceof Error ? err.message : String(err)}`,
    );
    return;
  }
  if (result?.pending) {
    if (!accountClaimWaitLogged) {
      log(
        `[AUTH] sessions are still owned by the previous login; waiting for that device to go offline`,
      );
      accountClaimWaitLogged = true;
    }
    return;
  }
  if (result?.more) {
    log(
      `[AUTH] moved ${result.moved ?? 0} sessions onto this account; more remain`,
    );
    return;
  }
  if (!deviceClaimSettled(result)) {
    // Kept, never discarded: the stamp is the only record of whom to claim from.
    log(
      `[AUTH] sessions stay with the previous account for now: ${result?.error ?? "not settled"}; asking again later`,
    );
    accountClaimRetryAt = Date.now() + DEVICE_CLAIM_PROOF_RETRY_MS;
    return;
  }
  if (result?.error) {
    log(
      `[AUTH] left the previous account's sessions in place: ${result.error}`,
    );
  } else if ((result?.moved ?? 0) > 0) {
    log(`[AUTH] moved ${result.moved} sessions onto this account`);
  }
  pendingAccountClaimUser = null;
  const current = activeConfig?.user_id;
  if (current) {
    try {
      writeDeviceAccountStamp(CONFIG_DIR, current, activeConfig?.auth_token);
    } catch (err) {
      log(
        `[AUTH] could not record the account stamp: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

let heartbeatTailnet:
  | ReturnType<
      typeof import("@codecast/machines/peerTransport").heartbeatTailnetField
    >
  | undefined;
async function sendHeartbeat(): Promise<void> {
  if (
    hasActiveCloudWork(
      lastSentAgentStatus.values(),
      appServerTurnProgress.size,
      [...lastSentAgentStatus.keys()].map((sessionId) =>
        subagentActiveAgoMs(sessionId),
      ),
    )
  )
    touchHostActivity();
  const config = readConfig();
  if (!config?.auth_token || !config?.convex_url) {
    return;
  }
  // `cast auth` rewrites config.json under a running daemon. Heartbeats
  // already read that file, so the device shows up on the new account while
  // transcript sync keeps the token from startup and files sessions on the
  // old one. Exit and let the supervisor start a process that syncs as the
  // account on disk. The stamp from the previous boot is the old account.
  const switchReason = accountSwitchRestartReason(
    activeConfig?.user_id,
    config.user_id,
  );
  if (switchReason) {
    log(
      `[AUTH] ${switchReason} — restarting so this machine syncs as the logged-in account`,
    );
    process.exit(0);
  }
  // Signed in again as the same account: the disk holds a new token while this
  // process keeps presenting the rejected one. Restart onto the new sign-in.
  if (
    ownTokenRejected &&
    activeConfig?.auth_token &&
    config.auth_token !== activeConfig.auth_token
  ) {
    log(
      "[AUTH] sign-in changed on disk after this daemon's token was rejected — restarting",
    );
    process.exit(0);
  }

  // Before publishing the account inventories, make sure the active logins are
  // in them — this is what makes a new `/login` (or `codex login`) show up in
  // Settings by itself.
  await maybeAutoSaveAccount();
  maybeAutoSaveCodexAccount();

  // Dynamic-client model inventory: recollect in the background when stale; a
  // fresh set rides a beat only until the server acks it (hash-gated).
  ensureModelInventoryFresh();
  const modelInventory = pendingModelInventoryPayload();
  // Capability inventory (skills/plugins/MCP): same ride — background scan,
  // hash-gated, with an hourly liveness floor. See capabilities/heartbeat.ts.
  ensureCapabilityInventoryFresh();
  const capabilityPayload = pendingCapabilityPayload();
  const capabilityContents = pendingCapabilityContents();
  const harnessChanges = unsentHarnessChanges();
  logNewHarnessChanges(harnessChanges);
  void refreshUpdateAvailable();

  try {
    const deviceHostname = await stableHostnameAsync();
    // A slow tailscaled never holds the beat: past the wait this beat says
    // nothing about the tailnet and the call fills the cache for the next one.
    const { heartbeatTailnetField, reportedPeerTailnet } =
      await import("@codecast/machines/peerTransport");
    heartbeatTailnet ??= heartbeatTailnetField();
    const tailnet = await heartbeatTailnet(
      localTailnetAsync().then((status) =>
        reportedPeerTailnet(
          selfTailnet(status),
          status,
          Object.values(os.networkInterfaces()).flatMap((list) =>
            (list ?? []).map((a) => a.address),
          ),
        ),
      ),
      500,
    );
    const siteUrl = resolveSiteUrl(config);
    // The body is built BEFORE the request timer starts. Its fields await
    // subprocesses and file reads (ioreg, account files, sync backlog), and
    // with the timer already running those ate the whole budget under load:
    // the fetch aborted before the first byte left, the outage clock read
    // "backend down", and self-heal restarted a healthy daemon every half
    // hour (2026-09-15). The timer bounds the network round trip only.
    const body = JSON.stringify({
      api_token: config.auth_token,
      version: daemonVersion || "unknown",
      platform,
      pid: process.pid,
      autostart_enabled: isAutostartEnabled(),
      has_tmux: hasTmux(),
      ...projectRootsHeartbeatFields(),
      // Per-repo git health (origin real? fetch ok? ahead/behind) — see gitPlane.ts.
      git_plane: gitPlaneHeartbeatPayload(),
      // The device's PUBLIC git key (gitIdentity.ts) — not a secret; the web
      // shows it so the user can grant this machine repo access.
      git_pubkey: deviceGitPubkey(),
      device_id: deviceId(),
      device_label: deviceLabel(),
      // Which daemon PROCESS is beating, so the server withholds a command
      // another daemon on this device already claimed.
      boot_id: BOOT_ID,
      // The machine's own name, kept separate from device_label (which a human
      // can override to anything). Purely a suggested default for the SSH host
      // in Settings → Devices — the daemon can't know whether it's reachable,
      // so nothing builds an attach command out of it unaided.
      device_hostname: deviceHostname,
      // The WSL distro this daemon runs in, so a Windows viewer can be handed
      // an attach command that works from PowerShell (wsl.exe -d <distro>).
      wsl_distro: wslDistroName(),
      is_remote_device: isRemoteDevice(),
      // On a team machine: its key and the Linux user this daemon runs as,
      // which is how the server knows whose user this is (hosts/team.ts).
      team_host: teamHostHeartbeat(),
      // A cloud host's own readiness (mirror, tools, [host] setup, logins on
      // disk) for the Machines page, sent only when it changes (cloud/hostReadiness.ts).
      host_readiness: isRemoteDevice() ? await hostReadinessNext() : undefined,
      // The line checkouts this machine offers (config.json `line`), sent
      // only when they change; the server places line runs by them (lineSlots.ts).
      line_slots: (lineSlotsReporter ??= new (
        await import("./lineSlots.js")
      ).LineSlotsReporter(log)).next(config),
      // Time since the last keyboard/mouse event anywhere on this machine
      // (macOS only; omitted elsewhere). Sent as a DURATION so the server can
      // anchor it to its own clock — daemon clock skew can't fake presence.
      // Powers the on-by-default machine_wide_presence push routing.
      input_idle_ms: (await readInputIdleMs()) ?? undefined,
      // Saved CC account profiles (names/emails/tiers only, never tokens) so
      // the web can render the account switcher. Recomputed when the
      // backing files change (mtime-keyed cache), so CLI-side saves and
      // fresh /logins surface on the next beat.
      cc_accounts: (await getAccountsHeartbeatPayloadAsync()) ?? undefined,
      // Codex (ChatGPT) account inventory — same shape as cc_accounts
      // (names/emails/plans + per-account usage, never tokens). Recomputed
      // when its backing files change (mtime-keyed cache).
      codex_accounts: getCodexAccountsHeartbeatPayload() ?? undefined,
      // Managed-provider-key metadata (pl-207): the device's ECDH public key
      // (not a secret — the web encrypts a key to it) + which providers have a
      // key here (ids only, never the keys). Lets the web show managed status
      // and seal a new key so Convex never sees plaintext.
      provider_key_pubkey: getProviderKeyPublicKey(CONFIG_DIR),
      managed_provider_ids: Object.keys(
        readProviderKeyStore(CONFIG_DIR),
      ).sort(),
      // What keeps this machine from reading each cloud agent provider (no
      // sign-in, expired, turned off for the account), so Settings does not
      // call it connected. Empty clears it.
      cloud_agent_blocks: cloudAgents.setupBlocks(),
      // Installed agent-feature snippets + stable mode, so the web Settings
      // page mirrors (and can toggle) this device's setup.
      settings: buildDeviceSettingsPayload(config) ?? undefined,
      // A newer CLI release this machine has not installed, for the device
      // page: "" once checked and none is newer, absent until the first check.
      // From the updater's cached manifest check, refreshed off the beat.
      update_available: updateChecked ? (updateAvailable ?? "") : undefined,
      // Whether this install can replace its own binary, and how it got here,
      // so the device page disables Update with the reason (update.ts).
      ...installChannel(),
      // The run answering the device row's update request, until restart.
      update_status: updateRun?.at !== undefined ? updateRun : undefined,
      // Changes codecast made to this machine's agent harness since the last
      // accepted beat (harness.ts), for the device's change history.
      harness_changes: harnessChanges.length > 0 ? harnessChanges : undefined,
      // Live model inventory for dynamic clients (opencode/pi), hash-gated so
      // the ~10KB list rides a beat only when it actually changed.
      model_inventory: modelInventory,
      capability_state: capabilityPayload,
      capability_contents: capabilityContents,
      // This machine's place on its tailnet (peer-transport.md); null when it is on none.
      tailnet,
      ...(await syncHealthFields()),
    });
    // Bound the request: an untimed fetch here can hang indefinitely (observed
    // on a long-running daemon), starving device presence. Fail fast + retry.
    const response = await fetch(`${siteUrl}/cli/heartbeat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(15000),
      body,
    });

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      // A rejected token is the daemon's own sign-in, not an outage: count it
      // toward authExpired, which an idle machine (nothing to sync) would
      // otherwise never reach while it looked healthy and synced nothing.
      if (response.status === 401) {
        if (!readDaemonState().authExpired) handleAuthFailure();
        return;
      }
      log(`Heartbeat failed: ${response.status} ${text}`);
      return;
    }
    heartbeatSupervisor.connect({
      siteUrl,
      bearer: config.auth_token,
      boot: BOOT_ID,
      machine: deviceId(),
      liveAgents: managedHeartbeatSessions.size,
      local: !isRemoteDevice(),
    });
    resetAuthFailureCount();
    // Same endpoint as the command poll: a beat that lands is proof the
    // backend is reachable, so the outage clock the poll feeds resets here
    // too. Self-heal then needs BOTH paths down for the whole threshold.
    backendOutage.markSuccess();
    void claimDeviceAccountIfNeeded();
    if (modelInventory) markModelInventorySent(modelInventory.hash);
    if (capabilityPayload) markCapabilityPayloadSent(capabilityPayload.hash);
    if (capabilityContents)
      markCapabilityContentsSent(capabilityContents.map((c) => c.hash));
    markHarnessChangesSent(harnessChanges);

    const data = await response.json();
    // The device row asks for an update (Settings > Daemon). Taken only when
    // this daemon's own check says a newer release exists, so a daemon that
    // just restarted on the new version never reinstalls it before the row clears.
    // The cached check is up to a day old, so each new request asks the
    // manifest once: a hotfix published after the last check was otherwise
    // invisible to the request until the next day (MacBook-Pro-2, 2026-11-14).
    const ask = data.update_request as { at?: number } | undefined;
    if (typeof ask?.at === "number" && updateRun?.at !== ask.at) {
      const at = ask.at;
      if (updateAvailable)
        void runSelfUpdate("update requested on the device page", at);
      else if (updateAskChecked !== at) {
        updateAskChecked = at;
        void refreshUpdateAvailable(true).then(() => {
          if (updateAvailable && updateRun?.at !== at)
            void runSelfUpdate("update requested on the device page", at);
        });
      }
    }
    if (data.commands && data.commands.length > 0) {
      log(`Received ${data.commands.length} remote command(s)`);
      await executeCommandBatch(data.commands, config, "HEARTBEAT");
    }

    // Capability convergence: one field read + one integer store per beat,
    // then the reconciler decides whether it has anything to do (mode off =
    // one field read; revisions equal = one compare). Fire-and-forget off the
    // beat: a slow disk must never delay presence, and a failure logs and
    // waits for the next beat. The kill switch works the moment the server
    // flips capabilities_mode, no CLI ship needed.
    recordConvergenceSignals(data);
    // Cloud hosts asleep with work queued for them (cloud.requestRemoteWake).
    // Only a local daemon gets the list, and only one whose registry knows the
    // host can boot it; the wake runs in a child so a 3-minute EC2 boot never
    // blocks this loop. Off the beat, fire-and-forget.
    if (Array.isArray(data.wake_devices) && data.wake_devices.length > 0) {
      for (const w of data.wake_devices as Array<{
        device_id: string;
        label: string | null;
      }>) {
        void wakeCloudDevice(w.device_id, w.label ?? undefined);
      }
    }
    void ensureProfileStores("heartbeat");
    // Team-gated agent snippets follow the team feature flags: install when a
    // team turns chat/calls on, disable when the last team turns it off.
    // The team policy that applies to this device, mirrored like sync_mode;
    // null clears it. Profile + team merge on every read (managedPolicy.ts).
    if (data.team_policy !== undefined) {
      const next = (data.team_policy ?? undefined) as
        | HeartbeatTeamPolicy
        | undefined;
      if (
        JSON.stringify(readConfig()?.team_policy ?? null) !==
        JSON.stringify(next ?? null)
      ) {
        log(
          next
            ? `Team policy from ${next.team_name}: ${JSON.stringify(next.policy)}`
            : "Team policy cleared",
        );
        patchConfig({ team_policy: next });
        if (activeConfig) activeConfig.team_policy = next;
      }
    }
    const policy = effectivePolicy(readConfig());
    writeEffectivePolicyFile(policy);
    // Snippets for capabilities the policy turns off ride the same reconcile.
    const policyAvailability = policySnippetAvailability(
      policy,
      readConfig()?.snippet_availability,
    );
    if (
      (data.snippet_availability &&
        typeof data.snippet_availability === "object") ||
      Object.keys(policyAvailability).length > 0
    ) {
      void reconcileGatedSnippets({
        ...(data.snippet_availability as Record<string, boolean> | undefined),
        ...policyAvailability,
      }).catch((err) =>
        log(`[SNIPPET] gated reconcile failed: ${String(err).slice(0, 160)}`),
      );
    }
    if (config.user_id) {
      const userId = config.user_id;
      const apiToken = config.auth_token;
      void import("./capabilities/projectWrites.js")
        .then(({ projectWritesSetting }) =>
          reconcileFromHeartbeat({
            siteUrl,
            apiToken,
            userId,
            home: process.env.HOME || require("os").homedir(),
            projectWrites: projectWritesSetting(readConfig()),
            log,
          }),
        )
        .catch((err) =>
          log(`[capabilities] reconcile failed: ${String(err).slice(0, 160)}`),
        );
    }

    for (const [source, { field }] of Object.entries(CLOUD_SESSION_SOURCES) as [
      CloudSessionSource,
      (typeof CLOUD_SESSION_SOURCES)[CloudSessionSource],
    ][]) {
      const wanted = data[field];
      if (
        typeof wanted !== "boolean" ||
        wanted === cloudSessionSyncOn(field, activeConfig?.[field])
      )
        continue;
      log(
        `${CLOUD_SESSION_SOURCES[source].label} sync ${wanted ? "on" : "off"} (account setting)`,
      );
      patchConfig({ [field]: wanted });
      if (activeConfig) activeConfig[field] = wanted;
      if (source === "claude") applyClaudeCloudSync(wanted);
      else if (wanted) cloudAgents.syncTurnedOn(source);
    }

    if (data.sync_mode !== undefined) applyServerSyncSettings(data);

    if (data.team_id !== undefined) {
      const currentConfig = readConfig();
      if (currentConfig && currentConfig.team_id !== data.team_id) {
        log(`Team ID updated from server: ${data.team_id}`);
        patchConfig({ team_id: data.team_id });
        if (activeConfig) {
          activeConfig.team_id = data.team_id;
        }
      }
    }

    if (data.agent_default_params !== undefined) {
      const currentConfig = readConfig();
      const serverParams = data.agent_default_params;
      const localParams = currentConfig?.agent_default_params;
      if (JSON.stringify(serverParams) !== JSON.stringify(localParams)) {
        log(
          `Agent default params updated from server: ${JSON.stringify(serverParams)}`,
        );
        patchConfig({ agent_default_params: serverParams });
        if (activeConfig) {
          activeConfig.agent_default_params = serverParams;
        }
      }
    }

    // ~/.claude/settings.json `model` mirrors the codecast default. A session's
    // `/model <x>` one-shot rewrites that file as a side effect; re-asserting
    // the pinned default here keeps the switch session-scoped in practice and
    // bare `claude` terminals on the model the user chose in codecast.
    if (data.default_models !== undefined) {
      try {
        const cause = {
          why: `codecast default model is ${data.default_models?.claude}`,
          automatic: true,
        };
        if (
          withHarnessCause(cause, () =>
            reconcileClaudeSettingsModel(data.default_models),
          )
        ) {
          log(
            `[DEFAULT-MODEL] settings.json model -> ${data.default_models?.claude} (codecast default)`,
          );
        }
      } catch (err) {
        log(
          `[DEFAULT-MODEL] settings.json reconcile failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  } catch (err) {
    log(`Heartbeat error: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** A definition's tool policy and prompt for an SDK launch: the argv and prompt the tmux path types as a shell fragment. */
async function sdkDefinitionFlags(
  def: AgentDefinitionSpec,
): Promise<{ args: string[]; appendSystemPrompt?: string; warning?: string }> {
  // Loaded inside the one command that launches from a definition (boot graph guard).
  const { definitionLaunchFlags, describeDropped } =
    await import("./agentLaunch.js");
  const { resolveAgentLaunch } =
    await import("@codecast/agents/agentDefinitions");
  const flags = definitionLaunchFlags(
    resolveAgentLaunch(def, { agent: "claude" }, "claude"),
    "claude",
  );
  const args = [
    ...flags.args,
    ...(flags.systemPrompt ? ["--system-prompt", flags.systemPrompt] : []),
  ];
  return {
    args,
    appendSystemPrompt: flags.systemPrompt
      ? undefined
      : flags.appendSystemPrompt,
    warning: describeDropped(def.name, flags.dropped) ?? undefined,
  };
}

/** Record that `sessionId` is this conversation's session, here and on the server. */
async function bindSessionToConversation(
  conversationId: string,
  sessionId: string,
  cwd: string,
): Promise<void> {
  const cache = readConversationCache();
  cache[sessionId] = conversationId;
  if (conversationCacheRef) conversationCacheRef[sessionId] = conversationId;
  saveConversationCache(cache);
  if (!syncServiceRef) return;
  // project_path/git_root follow the session's real cwd: it was launched there.
  // Off the caller's path: a start returns once its session runs, not once git answers.
  void getGitLocation(cwd).then((git) =>
    pushSessionIdBinding(
      conversationId,
      sessionId,
      cwd,
      git?.repoRoot || git?.root,
      git?.remoteUrl,
    ),
  );
}

/**
 * Bind and register a session that runs on the Claude SDK backend. Like a
 * codex app-server thread it has no pane, so it stays out of
 * resumeSessionCache (the pane health sweep would read it as dead).
 */
async function bindSdkSession(
  conversationId: string,
  sessionId: string,
  cwd: string,
): Promise<void> {
  const replaced = buildReverseConversationCache(readConversationCache())[
    conversationId
  ];
  if (replaced && replaced !== sessionId) stopManagedSessionHeartbeat(replaced);
  await bindSessionToConversation(conversationId, sessionId, cwd);
  clearHibernationPark(sessionId, conversationId);
  if (!syncServiceRef) return;
  syncServiceRef.claimSession(conversationId).catch(logConvexFailure);
  syncServiceRef.markSessionActive(conversationId).catch(logConvexFailure);
  syncServiceRef
    .registerManagedSession(
      sessionId,
      process.pid,
      undefined,
      conversationId,
      "sdk",
    )
    .catch(logConvexFailure);
  syncServiceRef
    .updateSessionAgentStatus(conversationId, "connected")
    .catch(logConvexFailure);
  ensureManagedSessionHeartbeat(sessionId);
}

/**
 * Launch a Claude session in an SDK host and bind it to its conversation: the
 * same launch start_session builds for a pane (argv, account, stable context,
 * launch token, worktree env), handed to the host as values. A session Claude
 * already wrote is resumed. Throws when the host does not come up; the backend
 * has dropped the binding by then.
 */
async function startClaudeSdkSession(o: {
  conversationId: string;
  sessionId: string;
  cwd: string;
  binary: string;
  binaryArgs: string[];
  definition?: AgentDefinitionSpec;
  unattended?: boolean;
  portIndex?: number;
  stableEnvVars: Record<string, string>;
  launchToken: string;
  account?: string;
  /** Where Claude wrote this session, when it already did (found by id, not guessed from cwd). */
  transcriptPath?: string;
  steps?: ReturnType<typeof stepTimer>;
}): Promise<void> {
  if (!claudeSdkBackend)
    throw new Error("the SDK backend is not running in this daemon");
  const definition = o.definition
    ? await sdkDefinitionFlags(o.definition)
    : null;
  if (definition?.warning)
    log(`[definition ${o.definition!.name}] ${definition.warning}`, "warn");
  const spec: SdkLaunchSpec = {
    conversationId: o.conversationId,
    sessionId: o.sessionId,
    // A start that names a session Claude already wrote continues it.
    resume:
      !!o.transcriptPath ||
      fs.existsSync(
        path.join(
          process.env.HOME || "",
          ".claude",
          "projects",
          claudeProjectDirName(o.cwd),
          `${o.sessionId}.jsonl`,
        ),
      ),
    cwd: o.cwd,
    toolFence: approvalToolFence(o.definition?.tools),
    unattended: o.unattended,
    executable: o.binary,
    args: [...o.binaryArgs, ...(definition?.args ?? [])],
    // The variables the tmux launch line sets, as values (no shell quoting to undo).
    env: {
      ...worktreeEnv(o.cwd),
      ...(hostAgentSocket() ? { SSH_AUTH_SOCK: hostAgentSocket()! } : {}),
      ...(o.portIndex !== undefined
        ? { AGENT_RESOURCE_INDEX: String(o.portIndex) }
        : {}),
      ...o.stableEnvVars,
      [LAUNCH_TOKEN_VAR]: o.launchToken,
      ...(isRemoteDevice() ? { [CLOUD_ENV_VAR]: "1" } : {}),
    },
    ...(definition?.appendSystemPrompt
      ? { appendSystemPrompt: definition.appendSystemPrompt }
      : {}),
    spawnPrefix: disclaimArgv(),
  };
  await claudeSdkBackend.start(o.conversationId, spec, o.account);
  o.steps?.mark("host_init");
  await bindSdkSession(o.conversationId, o.sessionId, o.cwd);
  o.steps?.mark("bind");
}

/**
 * Run an existing Grok session in a direct host (`grok agent stdio`, ACP)
 * instead of a pane: the same host, socket and delivery path as an SDK Claude
 * session (claudeSdk/grokSession.ts). The permission mode and model come from
 * the argv the tmux resume would use; the rules the session was created with
 * stay with it, since grok keeps them across a load.
 */
async function startGrokDirectSession(o: {
  conversationId: string;
  sessionId: string;
  cwd: string;
  args?: string[];
  resume?: boolean;
  unattended?: boolean;
}): Promise<string> {
  if (!claudeSdkBackend)
    throw new Error("the direct backend is not running in this daemon");
  const config = readConfig() ?? {};
  if (ensureGrokFolderTrusted(o.cwd))
    log(`grok folder trust granted for ${o.cwd}`);
  const configured = (getAgentArgs(config, "grok") ?? "")
    .split(/\s+/)
    .filter(Boolean);
  assertApprovalLaunchFlags("grok", configured, "agent_args.grok");
  const spec: SdkLaunchSpec = {
    agent: "grok",
    conversationId: o.conversationId,
    sessionId: o.sessionId,
    resume: o.resume ?? true,
    unattended: o.unattended,
    cwd: o.cwd,
    executable: launchBinary("grok", { warn: log }),
    args: o.args ?? configured,
    env: {
      ...worktreeEnv(o.cwd),
      ...(hostAgentSocket() ? { SSH_AUTH_SOCK: hostAgentSocket()! } : {}),
      ...(/^[a-z0-9]+$/i.test(o.conversationId)
        ? { [STABLE_ENV_CONVERSATION_ID]: o.conversationId }
        : {}),
      [LAUNCH_TOKEN_VAR]: launchTokenLedger().issue(
        `gk-direct-${o.conversationId.slice(-12)}`,
        o.sessionId,
      ),
      ...(isRemoteDevice() ? { [CLOUD_ENV_VAR]: "1" } : {}),
    },
  };
  await claudeSdkBackend.start(o.conversationId, spec);
  const sessionId =
    claudeSdkBackend.sessionFor(o.conversationId) ?? o.sessionId;
  await bindSdkSession(o.conversationId, sessionId, o.cwd);
  return sessionId;
}

/**
 * Move a live Claude conversation to the other backend, keeping its session id
 * and transcript (switch_claude_backend; the order and outcome live in
 * claudeSdk/switchBackend.ts). Both resumes are the ones every other path
 * takes: an SDK start of the existing session, or autoResumeSession's
 * `claude --resume` in a new pane.
 */
async function switchConversationBackend(
  conversationId: string,
  sessionIdHint: string | undefined,
  target: "sdk" | "tmux",
  interrupt: boolean,
  projectPath: string | undefined,
): Promise<{ result?: string; error?: string }> {
  const { readTranscriptCwd } = await import("./reconciliation.js");
  const sessionId =
    claudeSdkBackend?.sessionFor(conversationId) ??
    buildReverseConversationCache(readConversationCache())[conversationId] ??
    sessionIdHint;
  if (!sessionId || !CLAUDE_UUID_RE.test(sessionId))
    return { error: `No session for ${conversationId}` };
  if (target === "sdk" && !claudeSdkBackend)
    return { error: "This daemon has no direct backend; update codecast" };
  const transcript = findSessionFile(sessionId, { staleOk: true });
  // Which agent runs the session: the host's spec when it runs direct, else its transcript.
  const agent: "claude" | "grok" =
    claudeSdkBackend?.specFor(conversationId)?.agent ??
    (transcript?.agentType === "grok" ? "grok" : "claude");
  if (
    transcript &&
    transcript.agentType !== "claude" &&
    transcript.agentType !== "grok"
  )
    return { error: `A ${transcript.agentType} session has no direct backend` };
  const config = readConfig() ?? {};
  const binary = launchBinary(agent, { warn: log });
  // The mode the session runs in now, read before the old backend stops: the
  // resume on the other side keeps it (a person who moved a session out of
  // bypass must not get bypass back by switching backends).
  const permissionMode =
    (claudeSdkBackend?.permissionModeFor(conversationId) ??
      lastHookStatus.get(sessionId)?.permission_mode) ||
    undefined;
  // The folder the session runs in: its host spec, else the one its transcript records, else its project.
  const recorded =
    claudeSdkBackend?.specFor(conversationId)?.cwd ??
    (transcript?.agentType === "claude"
      ? readTranscriptCwd(transcript.path)
      : transcript?.agentType === "grok"
        ? grokSessionCwdFromTranscriptPath(transcript.path)
        : undefined) ??
    projectPath;
  const cwd = recorded ? (validatePath(recorded) ?? undefined) : undefined;
  const onSdk = () => !!claudeSdkBackend?.owns(conversationId);
  const outcome = await switchClaudeBackend(
    {
      current: () => (onSdk() ? "sdk" : "tmux"),
      busy: async () => {
        const status = currentAgentStatus(sessionId);
        if (!MID_TURN_AGENT_STATUSES.has(status ?? "")) return null;
        if (onSdk()) return status!;
        // A pane at its prompt has no turn, whatever the last hook said (an Escape fires no Stop hook).
        const { tmuxTarget: pane } = await resolveSessionCommandPane(
          conversationId,
          sessionId,
          agent,
        );
        if (!pane) return null;
        const { state } = await captureTmuxLiveState(
          pane,
          glyphlessPromptPattern(agent),
          agent === "grok" ? GROK_TRUST_PANE_CAPTURE_LINES : 25,
        ).catch(() => ({ state: null as TmuxLiveState | null }));
        return state === "idle" || state === "exited" ? null : status!;
      },
      sdkRefusal: async () =>
        !cwd
          ? `no folder found for ${shortId(sessionId)}`
          : agent === "grok"
            ? null
            : sdkBackendRefusal(binary),
      interrupt: async () => {
        if (onSdk()) {
          await claudeSdkBackend!.interrupt(conversationId);
          return;
        }
        const { tmuxTarget: pane } = await resolveSessionCommandPane(
          conversationId,
          sessionId,
          agent,
        );
        if (pane) {
          await tmuxExec(["send-keys", "-t", pane, "Escape", "Escape"]);
          observeSessionInput(sessionId, { kind: "escape" });
        }
      },
      settleResumes: async () => {
        const inFlight = resumeInFlight.get(sessionId);
        if (inFlight)
          await Promise.race([
            inFlight.catch(() => false),
            new Promise((r) => setTimeout(r, RESUME_IN_FLIGHT_TIMEOUT_MS)),
          ]);
      },
      stop: async () => {
        const { registeredUnfencedApproval } =
          await import("./execution/approval-decision-client.js");
        await registeredUnfencedApproval(conversationId)
          ?.end()
          .catch(() => {});
        await stopLocalSessionBackends(conversationId, sessionId);
      },
      startSdk: async () => {
        if (agent === "grok") {
          await startGrokDirectSession({
            conversationId,
            sessionId,
            cwd: cwd!,
          });
          return;
        }
        const { binaryArgs } = buildLaunchArgs({
          agentType: "claude",
          configuredArgs: getConfiguredAgentArgs("claude", config),
          permFlags: claudePermissionFlagsFor(permissionMode, config),
          defaultFlags: getDefaultParamFlags("claude", config),
          assignedClaudeSessionId: sessionId,
        });
        const pin = await syncServiceRef
          ?.pinForResume(conversationId)
          .catch(() => null);
        await startClaudeSdkSession({
          conversationId,
          sessionId,
          cwd: cwd!,
          binary,
          binaryArgs: sanitizeBinaryArgs(binaryArgs),
          stableEnvVars: /^[a-z0-9]+$/i.test(conversationId)
            ? { [STABLE_ENV_CONVERSATION_ID]: conversationId }
            : {},
          launchToken: launchTokenLedger().issue(
            `cc-claude-${conversationId.slice(-12)}`,
            sessionId,
          ),
          account: pin?.cc_account ?? undefined,
          transcriptPath:
            transcript?.agentType === "claude" ? transcript.path : undefined,
        });
      },
      startTmux: () =>
        autoResumeSession(
          sessionId,
          readTitleCache(),
          cwd,
          conversationId,
          agent,
          {
            ...USER_RESUME,
            duringBackendSwitch: true,
            ...(permissionMode && { permissionMode }),
          },
        ),
      requeue: () => clearConversationResumeState(conversationId, sessionId),
      log: (line) => log(line),
    },
    { target, interrupt, holdKeys: [conversationId, sessionId] },
  );
  if (!outcome.ok) {
    log(
      `[backend-switch] ${conversationId.slice(0, 12)} stays put: ${outcome.message}`,
    );
    return { error: outcome.message };
  }
  if (outcome.fellBack)
    syncServiceRef
      ?.setSessionError(
        conversationId,
        `Could not start the direct connection, so this session runs in the terminal: ${outcome.fellBack}`,
      )
      .catch(logConvexFailure);
  log(
    `[backend-switch] ${conversationId.slice(0, 12)} (${shortId(sessionId)}) runs on ${outcome.backend}${outcome.already ? " (already)" : ""}`,
  );
  return {
    result: JSON.stringify({
      backend: outcome.backend,
      ...(outcome.already ? { already: true } : {}),
      ...(outcome.fellBack ? { fell_back: outcome.fellBack } : {}),
    }),
  };
}

/**
 * Run a `cast <args...>` subcommand in a child process WITHOUT blocking the
 * daemon's event loop. Critical for long, I/O-heavy subcommands (e.g. a remote
 * move that scp's a multi-GB git bundle): a synchronous execFileSync would
 * freeze the single-threaded event loop, the `startEventLoopMonitor` tick would
 * stop, lastHeartbeatTick would go stale, and the watchdog would SIGKILL the
 * daemon mid-operation. Awaiting the child's 'exit' event yields to the loop so
 * heartbeats keep flowing. A hard timeout guards against a truly hung child.
 */
// Team-gated snippets (chat, calls) follow their team feature flag. The
// heartbeat carries, per gated slug, whether ANY of the user's teams has the
// feature on; planGatedSnippets (gatedSnippets.ts) decides what changed and
// this runs each change through the same `cast install` the web toggle and a
// human use — install on the way up, disable on the way down.
let gatedReconcileInFlight = false;
async function reconcileGatedSnippets(
  avail: Record<string, boolean>,
): Promise<void> {
  if (gatedReconcileInFlight) return;
  const cfg = readConfig();
  if (!cfg) return;
  const prev = cfg.snippet_availability ?? {};
  const plan = planGatedSnippets(prev, avail, cfg as any);
  const nothingNew = Object.keys(plan.next).every(
    (k) => prev[k] === plan.next[k],
  );
  if (nothingNew && plan.actions.length === 0) return;
  gatedReconcileInFlight = true;
  try {
    let touched = false;
    const next = { ...plan.next };
    for (const { slug, enable } of plan.actions) {
      const cliArgs = enable
        ? ["install", slug]
        : ["install", slug, "--disable"];
      log(
        `[SNIPPET] ${enable ? "installing" : "disabling"} ${slug} (team feature ${enable ? "on" : "off"})`,
      );
      const res = await runCastCommand(cliArgs, {
        timeoutMs: 60 * 1000,
        env: harnessCauseEnv({
          why: `a team turned ${slug} ${enable ? "on" : "off"}`,
          automatic: true,
        }),
      });
      if (res.code !== 0) {
        // Left unrecorded on purpose: the next beat retries it.
        log(
          `[SNIPPET] cast ${cliArgs.join(" ")} failed (exit ${res.code}): ${(res.stderr || res.stdout || "").trim().slice(-200)}`,
        );
        if (prev[slug] === undefined) delete next[slug];
        else next[slug] = prev[slug];
        continue;
      }
      touched = true;
    }
    patchConfig({ snippet_availability: next });
    // Report the new snippet state now rather than on the next beat.
    if (touched) await sendHeartbeat().catch(() => {});
  } finally {
    gatedReconcileInFlight = false;
  }
}

// One detached `cast migrate run` per batch on this machine; a second
// migrate_sessions for the same batch (a retry that re-woke us while the
// first runner is still going) must not start a competing runner — the two
// would race the same rows. Dead pids drop out on the next check.
const migrationRunners = new Map<string, number>();

export function startMigrationRunner(batchId: string): {
  started: boolean;
  pid?: number;
  reason?: string;
  log?: string;
} {
  return startMigrateChild(batchId, ["migrate", "run", batchId]);
}

/** A detached `cast migrate …` child keyed by its batch or request id, logging to ~/.codecast/migrations/<key>.log. */
function startMigrateChild(
  key: string,
  args: string[],
): { started: boolean; pid?: number; reason?: string; log?: string } {
  const running = migrationRunners.get(key);
  if (running && isPidAlive(running))
    return {
      started: false,
      pid: running,
      reason: "already running on this machine",
    };
  const logDir = path.join(CONFIG_DIR, "migrations");
  let logFd: number | undefined;
  let logPath: string | undefined;
  try {
    fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
    logPath = path.join(logDir, `${key}.log`);
    logFd = fs.openSync(logPath, "a", 0o600);
  } catch {
    /* stdio falls back to ignore */
  }
  const { cmd, prefixArgs } = resolveCastInvocation();
  try {
    const child = spawn(cmd, [...prefixArgs, ...args], {
      env: { ...process.env, PATH: agentSpawnPath() },
      stdio: ["ignore", logFd ?? "ignore", logFd ?? "ignore"],
      detached: true,
    });
    child.unref();
    if (logFd !== undefined) {
      try {
        fs.closeSync(logFd);
      } catch {
        /* parent's copy only */
      }
    }
    if (!child.pid) return { started: false, reason: "spawn returned no pid" };
    migrationRunners.set(key, child.pid);
    return { started: true, pid: child.pid, log: logPath };
  } catch (err) {
    if (logFd !== undefined) {
      try {
        fs.closeSync(logFd);
      } catch {
        /* */
      }
    }
    return {
      started: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Run a `cast decide --run` command a person approved, and report it. */
async function runApprovedCast(
  decisionId: string,
  argv: string[],
  cwd: string | undefined,
): Promise<void> {
  const report = (
    state: "running" | "done" | "failed",
    extra: { exit_code?: number; output?: string } = {},
  ) =>
    syncServiceRef
      ?.reportCommandRun({ decision_id: decisionId, state, ...extra })
      .catch((err: Error) =>
        log(`[RUN] report ${state} for ${decisionId} failed: ${err.message}`),
      );
  await report("running");
  // A person's shell, so the CLI sends no from_session and the act is theirs.
  const env = personEnv();
  if (cwd) env.CODECAST_CWD = cwd;
  log(`[RUN] ${decisionId}: cast ${argv.join(" ").slice(0, 200)}`);
  const res = await runCastCommand(argv, {
    env,
    cwd,
    timeoutMs: RUN_TIMEOUT_MS,
    inheritEnv: false,
  });
  const output = [res.stdout, res.stderr].filter((x) => x.trim()).join("\n");
  await report(res.code === 0 ? "done" : "failed", {
    ...(res.code !== null ? { exit_code: res.code } : {}),
    output:
      res.code === null
        ? `${output}\nStopped after ${RUN_TIMEOUT_MS / 60000} minutes.`
        : output,
  });
}

export function runCastCommand(
  args: string[],
  opts: {
    timeoutMs?: number;
    killGroup?: boolean;
    env?: Record<string, string>;
    cwd?: string;
    inheritEnv?: boolean;
    onStdoutLine?: (line: string) => void;
    onSpawn?: (pid: number) => void;
    onExit?: () => void;
  } = {},
  invocation = resolveCastInvocation(),
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const timeoutMs = opts.timeoutMs ?? 30 * 60 * 1000;
  // Each complete stdout line as it arrives, for a caller following the
  // child's progress; the whole output still comes back at exit.
  let partial = "";
  const takeLines = (chunk: string) => {
    if (!opts.onStdoutLine) return;
    partial += chunk;
    const lines = partial.split("\n");
    partial = lines.pop() ?? "";
    for (const line of lines) {
      try {
        opts.onStdoutLine(line);
      } catch {
        /* a watcher's failure is not the child's */
      }
    }
  };
  const { cmd, prefixArgs } = invocation;
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, [...prefixArgs, ...args], {
        // The daemon's launchd PATH has no node/bun/homebrew; the cast shim and
        // anything it execs (a browser driver, claude) need the agent PATH.
        env: {
          ...(opts.inheritEnv === false ? {} : process.env),
          ...opts.env,
          PATH: agentSpawnPath(),
        },
        stdio: ["ignore", "pipe", "pipe"],
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        // killGroup: the child leads its own process group so the cap can
        // take its grandchildren with it (an `ssh -N` forward survives its
        // parent's SIGKILL and would hold the host awake otherwise). Such a
        // child also outlives a daemon death, but only until its own
        // deadline (BROWSER_SYNC_CARRY_DEADLINE_MS), which closes the forward.
        ...(opts.killGroup ? { detached: true } : {}),
      });
    } catch (err) {
      resolve({ code: -1, stdout, stderr: String(err) });
      return;
    }
    if (child.pid) opts.onSpawn?.(child.pid);
    const timer = setTimeout(() => {
      if (opts.killGroup && child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          /* group already gone */
        }
      }
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }, timeoutMs);
    child.stdout?.on("data", (d) => {
      const s = d.toString();
      stdout += s;
      takeLines(s);
    });
    child.stderr?.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      opts.onExit?.();
      resolve({ code: -1, stdout, stderr: `${stderr}${String(err)}` });
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      opts.onExit?.();
      resolve({ code, stdout, stderr });
    });
  });
}

/**
 * True when a conversation is owned by a DIFFERENT device, whatever that
 * device's liveness — so THIS daemon must not run, deliver, resume or answer
 * the session. Ownership is the server's routing decision, and only a person
 * moves it: the header chip restamps the owner before any other device is asked
 * to touch the session. Covers a local peer and a remote Mac a session was
 * moved to alike — auto-routing never assigns a remote owner (pickOwnerDevice
 * excludes remotes), so a remote owner is always a deliberate server that
 * genuinely runs the session, and a second daemon answering beside it is the
 * move's split-brain.
 */
export function ownedByOtherDevice(
  owner: { ownerDeviceId?: string | null } | null | undefined,
  localDeviceId: string,
): boolean {
  return !!owner?.ownerDeviceId && owner.ownerDeviceId !== localDeviceId;
}

// The same rule against THIS daemon's device id.
function ownedByAnotherDevice(
  info: { ownerDeviceId?: string | null } | null | undefined,
): boolean {
  return ownedByOtherDevice(info, deviceId());
}

// Every resume driven by a resume_session / fork_session command — i.e. a human
// pressing Restart/Resume/Fork. See ResumeOptions.userInitiated.
const USER_RESUME = { userInitiated: true } as const;

/**
 * Whether THIS daemon may resume a conversation, given who owns it. Two rules,
 * one owner lookup:
 *   - EVERY device: never resume a conversation owned by a DIFFERENT device,
 *     online or not (ownedByOtherDevice) — the same rule the command queue
 *     (executeRemoteCommand) applies. A person
 *     reclaims such a session with the header chip, which restamps the owner
 *     first; the daemon never adopts it on its own.
 *   - REMOTE devices only: a remote daemon (the cloud Mac) manages ONLY sessions
 *     explicitly OWNED by it. Unlike the primary local daemon it must not adopt
 *     unowned sessions — doing so reconstitutes the user's real sessions from
 *     Convex and double-manages them (cross-device stomp).
 * An unowned conversation proceeds on a local daemon.
 */
export function resumeOwnerVerdict(input: {
  conversationId: string | undefined;
  localDeviceId: string;
  isRemote: boolean;
  owner: OwnerInfo;
}): ResumeOwnerVerdict {
  if (ownedByOtherDevice(input.owner, input.localDeviceId)) {
    return "owned_by_other_device";
  }
  if (!input.isRemote) return "proceed";
  if (!input.conversationId) return "remote_no_conversation";
  if (input.owner?.ownerDeviceId !== input.localDeviceId)
    return "remote_unowned";
  return "proceed";
}

export function clearSessionTrackingForKill(
  sessionId: string | null | undefined,
): void {
  if (!sessionId) return;
  // NOTE on restartingSessionIds: killConversationBackends never cleared it, and
  // this does. Harmless today because Restart enqueues kill and resume as two
  // separate daemon commands, so the guard is not yet set when the kill runs. It
  // stops being harmless if those ever land together or in-process: the guard is
  // what tells the watchdog "a restart is in progress, don't mark this
  // completed", so clearing it mid-restart would make Restart complete the
  // session instead of restarting it. If you couple them, drop this line.
  stopManagedSessionHeartbeat(sessionId);
  stopCodexPermissionPoller(sessionId);
  forgetHibernationPark(sessionId);
  resumeSessionCache.delete(sessionId);
  sessionProcessCache.delete(sessionId);
  resumeInFlight.delete(sessionId);
  resumeInFlightStarted.delete(sessionId);
  restartingSessionIds.delete(sessionId);
  awaitingAskUserQuestion.delete(sessionId);
  openPermissionDialogs.delete(sessionId);
  preAskUserQuestionStatus.delete(sessionId);
  lastAgentStatusSentAt.delete(sessionId);
  keystrokeInference.cancel(sessionId);
}

// Test/inspection seam: which per-session kill-teardown maps still hold an entry.
export function sessionKillTrackingSnapshot(
  sessionId: string,
): Record<string, boolean> {
  return {
    pane: resumeSessionCache.has(sessionId),
    resumeInFlight: resumeInFlight.has(sessionId),
    resumeInFlightStarted: resumeInFlightStarted.has(sessionId),
    restarting: restartingSessionIds.has(sessionId),
    process: sessionProcessCache.has(sessionId),
  };
}

export async function killLocalPanesForConversation(
  conversationId: string,
  sessionIdHint: string | undefined,
  context: string,
): Promise<number> {
  return (await ensureSessionProcess()).killLocalPanesForConversation(
    conversationId,
    sessionIdHint,
    context,
  );
}

async function killConversationBackends(
  ...args: Parameters<SessionProcessFacade["killConversationBackends"]>
): Promise<{ result?: string; error?: string }> {
  return (await ensureSessionProcess()).killConversationBackends(...args);
}

async function killConversationBackendsForAgentSwitch(
  conversationId: string,
  sessionIdHint?: string,
): Promise<{ result?: string; error?: string }> {
  return (await ensureSessionProcess()).killConversationBackendsForAgentSwitch(
    conversationId,
    sessionIdHint,
  );
}

/** The cwd of a tmux pane, or undefined when tmux cannot say. */
async function tmuxPaneCwd(target: string): Promise<string | undefined> {
  try {
    const { stdout } = await tmuxExec(
      ["display-message", "-p", "-t", target, "#{pane_current_path}"],
      { timeout: 4000 },
    );
    const p = stdout.trim();
    return p.startsWith("/") ? p : undefined;
  } catch {
    return undefined;
  }
}

const panePermissionModeLocks = new Map<string, Promise<unknown>>();
function withPanePermissionModeLock<T>(
  tmuxTarget: string,
  run: () => Promise<T>,
): Promise<T> {
  const prior = panePermissionModeLocks.get(tmuxTarget) ?? Promise.resolve();
  const next = prior.catch(() => {}).then(run);
  panePermissionModeLocks.set(tmuxTarget, next);
  next
    .finally(() => {
      if (panePermissionModeLocks.get(tmuxTarget) === next)
        panePermissionModeLocks.delete(tmuxTarget);
    })
    .catch(() => {});
  return next;
}

// The session behind a conversation, for a command that arrived before the
// conversation cache learned about a just-created session: retry the reverse
// lookup for a few seconds before giving up.
async function resolveCommandSessionId(
  conversationId: string,
): Promise<string | undefined> {
  for (let i = 0; i < 11; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, 500));
    const sessionId = buildReverseConversationCache(readConversationCache())[
      conversationId
    ];
    if (sessionId) return sessionId;
  }
  return undefined;
}

// A permission mode read off the pane after a shift+tab is the truth of the
// moment; the next hook post carries it too, but only when the agent next
// does something. Record it as if a hook had posted it: same last-status
// record, same file, same publish, so every consumer downstream (phantom
// bypass suppression, the web's pill) sees it now. Without a prior hook
// record the status comes from the pane itself, and an unreadable pane
// publishes nothing rather than a guess.
function recordObservedPermissionMode(
  sessionId: string,
  conversationId: string,
  mode: PermissionMode,
  pane: string,
): void {
  const prev = lastHookStatus.get(sessionId);
  if (prev?.permission_mode === mode) return;
  let status = prev?.status;
  if (!status) {
    const live = classifyTmuxLiveState(extractTmuxLiveRegion(pane));
    if (live === "busy") status = "working";
    else if (live === "idle") status = "idle";
    else return;
  }
  const data: HookStatusData = {
    ...prev,
    status,
    ts: Math.floor(Date.now() / 1000),
    permission_mode: mode,
  };
  lastHookStatus.set(sessionId, data);
  queueAgentStatusWrite(sessionId, () => lastHookStatus.get(sessionId) || data);
  if (syncServiceRef)
    publishHookStatus(
      syncServiceRef,
      conversationId,
      sessionId,
      data,
      false,
      true,
    );
}

// The head-window allowance is hit by every long transcript on every pass, and
// was a fifth of daemon.log. It is expected, so it stays out of the file;
// other metadata warnings are news.
function transcriptWarningLevel(warning: string): LogLevel {
  return /allowance exhausted/.test(warning) ? "debug" : "info";
}

async function flushRemoteLogs(): Promise<void> {
  await flushRemoteLogsViaHttp();
}

function ensureConfigDir(): void {
  if (!fs.existsSync(CONFIG_DIR)) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  }
}

type ConfigDiagnosis =
  | { ok: true; config: Config; convexUrl: string }
  | { ok: false; reason: string };

function diagnoseConfig(): ConfigDiagnosis {
  if (!fs.existsSync(CONFIG_FILE)) {
    return {
      ok: false,
      reason: "Waiting for configuration... (run 'cast auth' to set up)",
    };
  }
  let raw: string;
  try {
    raw = fs.readFileSync(CONFIG_FILE, "utf-8");
  } catch (err) {
    return {
      ok: false,
      reason: `[ERROR] Cannot read ${CONFIG_FILE}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  let config: Config;
  try {
    config = applyManagedPolicy(JSON.parse(raw) as Config);
  } catch (err) {
    return {
      ok: false,
      reason: `[ERROR] ${CONFIG_FILE} is not valid JSON: ${err instanceof Error ? err.message : String(err)} — run 'cast auth' to recreate`,
    };
  }
  if (config.auth_token) {
    try {
      config.auth_token = bearerFromStored(config.auth_token, { heal: true });
    } catch (err) {
      if (err instanceof TokenDecryptError) {
        return {
          ok: false,
          reason: `[ERROR] Auth token cannot be decrypted on this machine (${err.message}) — run 'cast auth' to re-encrypt`,
        };
      }
      throw err;
    }
  }
  if (!config.user_id) {
    return {
      ok: false,
      reason: `[ERROR] ${CONFIG_FILE} is missing user_id — run 'cast auth' to fix`,
    };
  }
  const convexUrl = config.convex_url || process.env.CONVEX_URL;
  if (!convexUrl) {
    return {
      ok: false,
      reason: `[ERROR] ${CONFIG_FILE} is missing convex_url and CONVEX_URL is not set — run 'cast auth' to fix`,
    };
  }
  return { ok: true, config, convexUrl };
}

function readConfig(): Config | null {
  const diag = diagnoseConfig();
  return diag.ok ? diag.config : null;
}

// Codex counterpart of the Claude SessionStart hook: same shared builder, with
// per-session launch prefs (from start_session args) overriding the machine's
// config defaults. Returns the block text plus the structured item list the
// caller records on the conversation.
export async function buildCodexStableContext(
  config: Config | null,
  cwd?: string,
  prefs?: StableLaunchPrefs,
  session?: string,
): Promise<BuiltStableContext | undefined> {
  const opts = stableLaunchOptions(config, cwd, prefs, session);
  return opts ? buildStableContext(config, opts) : undefined;
}

/** The stable-context build a launch asks for: its own prefs over the machine's config. Null when it is off. */
function stableLaunchOptions(
  config: Config | null,
  cwd?: string,
  prefs?: StableLaunchPrefs,
  session?: string,
): BuildStableContextOptions | null {
  let mode: "team" | "solo" | null;
  if (prefs?.stable_mode === "off") mode = null;
  else if (prefs?.stable_mode === "team" || prefs?.stable_mode === "solo")
    mode = prefs.stable_mode;
  else mode = config?.stable_mode ?? null;
  if (!mode) return null;
  return {
    mode,
    global: !!config?.stable_global,
    exclude: prefs?.stable_exclude ?? [],
    cwd,
    session,
  };
}

/** A stable-context card represents context that reached a real Codex thread.
 * Never publish it before threadStart resolves: app-server startup can fail and
 * fall back to tmux, where no developerInstructions were injected. */
/**
 * grok gets the stable-context feed at launch through `--rules` (see
 * grokStableRulesFragment): build it in-process exactly as the codex app-server
 * path does, write it to a private file the pane's shell substitutes in, and
 * record what was injected against the conversation. Returns the file path, or
 * undefined when stable mode is off for this launch.
 */
export async function writeGrokStableRulesFile(
  config: Config | null,
  cwd: string | undefined,
  prefs: StableLaunchPrefs | undefined,
  key: string,
  conversationId?: string,
): Promise<string | undefined> {
  const built = await buildCodexStableContext(
    config,
    cwd,
    prefs,
    conversationId,
  );
  if (!built) return undefined;
  const dir = path.join(CONFIG_DIR, "stable-rules");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${key.replace(/[^A-Za-z0-9_-]/g, "_")}.md`);
  fs.writeFileSync(file, built.text, { mode: 0o600 });
  if (conversationId && config) {
    recordStableContext(config, {
      conversation_id: conversationId,
      data: built.data,
    }).catch(() => {});
  }
  return file;
}

export async function startCodexThreadThenRecordStableContext<T>(
  startThread: () => Promise<T>,
  record?: () => void,
): Promise<T> {
  const response = await startThread();
  try {
    record?.();
  } catch {
    // Recording is optional and must not turn a successful thread start into
    // a fallback launch.
  }
  return response;
}

function patchConfig(updates: Partial<Config>): void {
  const config = readConfig();
  if (!config) return;
  Object.assign(config, updates);
  writeStoredConfig(CONFIG_FILE, config);
}

// conversations.json is >1MB on a busy machine, and hot paths (heartbeat
// maintenance, delivery, sweeps) read it per session — parsing it fresh each
// call cost ~85ms a call and was a top contributor to the loop freezes behind
// the "daemon under load" badge. Memoize the parse, validated by stat so a
// write from anywhere (including another process) invalidates it. Callers
// mutate the returned object then saveConversationCache it, so the memo shares
// the object and save refreshes the stamp.
let conversationCacheMemo: {
  data: ConversationCache;
  mtimeMs: number;
  size: number;
} | null = null;

function readConversationCache(): ConversationCache {
  const cacheFile = path.join(CONFIG_DIR, "conversations.json");
  let stat: fs.Stats;
  try {
    stat = fs.statSync(cacheFile);
  } catch {
    return {};
  }
  if (
    conversationCacheMemo &&
    conversationCacheMemo.mtimeMs === stat.mtimeMs &&
    conversationCacheMemo.size === stat.size
  ) {
    return conversationCacheMemo.data;
  }
  try {
    const data = JSON.parse(
      fs.readFileSync(cacheFile, "utf-8"),
    ) as ConversationCache;
    conversationCacheMemo = { data, mtimeMs: stat.mtimeMs, size: stat.size };
    return data;
  } catch {
    return {};
  }
}

function saveConversationCache(cache: ConversationCache): void {
  const cacheFile = path.join(CONFIG_DIR, "conversations.json");
  fs.writeFileSync(cacheFile, JSON.stringify(cache, null, 2));
  try {
    const stat = fs.statSync(cacheFile);
    conversationCacheMemo = {
      data: cache,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
    };
  } catch {
    conversationCacheMemo = null;
  }
}

let projectMapCache: Record<string, string> | null = null;
function readProjectMap(): Record<string, string> {
  if (projectMapCache) return projectMapCache;
  try {
    projectMapCache = JSON.parse(
      fs.readFileSync(PROJECT_MAP_FILE, "utf-8"),
    ) as Record<string, string>;
  } catch {
    projectMapCache = {};
  }
  return projectMapCache;
}

// Remember that a repo identified by `key` (its basename, or a recorded remote path)
// lives at `localDir` on this machine. Gated to actual git-repo roots so the map stays a
// small, accurate index — this excludes $HOME, /tmp, and parent dirs like ~/src that a
// project-dir scan would otherwise decode and record as misleading entries. Only persists
// real, changed entries.
function recordProjectMapping(key: string, localDir: string): void {
  if (!key || !localDir) return;
  if (!fs.existsSync(path.join(localDir, ".git"))) return;
  const map = readProjectMap();
  if (map[key] === localDir) return;
  map[key] = localDir;
  try {
    fs.writeFileSync(PROJECT_MAP_FILE, JSON.stringify(map, null, 2));
    projectMapCache = map;
  } catch {}
}

export { generateTitleFromMessage } from "./workers/ingestMetadata.js";
// Muse's tail classifier lives in the ingest worker module (the single home —
// unlike the older pi/grok classifiers, which predate that seam and exist in
// both places) and is wired into the daemon's classifier map below.
import {
  classifyGrokTranscriptTail,
  classifyOpencodeTranscriptTail,
  classifyPiTranscriptTail,
} from "./workers/ingestMetadata.js";

export {
  classifyGrokTranscriptTail,
  classifyOpencodeTranscriptTail,
  classifyPiTranscriptTail,
};

// Every watcher event, the command poll and the sweeps read the state file
// first; on a 200 session fleet that is one sync read per transcript append.
// A short memo makes a burst pay one read. The CLI writes the file too (auth
// expiry, sync pause), so the memo expires instead of trusting this process's
// last write, and saveDaemonState reads fresh so a merge never drops another
// writer's fields.
let daemonStateMemo: { state: DaemonState; at: number } | null = null;
const DAEMON_STATE_MEMO_MS = 1_000;
function readDaemonState(opts?: { fresh?: boolean }): DaemonState {
  if (
    !opts?.fresh &&
    daemonStateMemo &&
    Date.now() - daemonStateMemo.at < DAEMON_STATE_MEMO_MS
  )
    return daemonStateMemo.state;
  let state: DaemonState = {};
  if (fs.existsSync(STATE_FILE)) {
    try {
      state = JSON.parse(fs.readFileSync(STATE_FILE, "utf-8")) as DaemonState;
    } catch {}
  }
  daemonStateMemo = { state, at: Date.now() };
  return state;
}

function saveDaemonState(updates: Partial<DaemonState>): void {
  try {
    const current = readDaemonState({ fresh: true });
    const newState = { ...current, ...updates, timestamp: Date.now() };
    fs.writeFileSync(STATE_FILE, JSON.stringify(newState, null, 2), {
      mode: 0o600,
    });
    daemonStateMemo = { state: newState, at: Date.now() };
  } catch (err) {
    log(
      `Failed to write daemon state: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// This process's token has been refused at least once (sendHeartbeat restarts
// onto a new sign-in on disk).
let ownTokenRejected = false;
function handleAuthFailure(): boolean {
  ownTokenRejected = true;
  const state = readDaemonState();
  const currentCount = (state.authFailureCount || 0) + 1;

  if (currentCount >= AUTH_FAILURE_THRESHOLD) {
    logError(
      `Auth failed ${currentCount} times consecutively - marking auth as expired`,
    );
    saveDaemonState({ authExpired: true, authFailureCount: currentCount });
    void noteTeamRemoval();
    return true;
  }

  log(`Auth failure ${currentCount}/${AUTH_FAILURE_THRESHOLD} - will retry`);
  saveDaemonState({ authFailureCount: currentCount });
  return false;
}

/** A managed machine whose team took it out says so (daemon state removedBy) instead of only "expired". */
async function noteTeamRemoval(): Promise<void> {
  const siteUrl = getSiteUrl();
  if (!siteUrl) return;
  const { removedByTeam } = await import("./mdm.js");
  const team = await removedByTeam(siteUrl, deviceId()).catch(() => null);
  if (team) saveDaemonState({ removedBy: team });
}

function resetAuthFailureCount(): void {
  const state = readDaemonState();
  if (state.authFailureCount && state.authFailureCount > 0) {
    saveDaemonState({ authFailureCount: 0 });
  }
}

// Sync-scope rules (test-scratch exclusion, excluded-paths, selected-projects
// allowlist) live in their own leaf module (./syncScope.js) so the
// reconciliation loop and `cast doctor` can share the EXACT same rules without
// importing this giant daemon module. Imported at the top and re-exported here
// for backward compatibility with tests that import them from "./daemon.js".
export { TEST_SCRATCH_DIRNAME, isTestArtifactPath, isProjectAllowedToSync };

// Eight git child processes per call, and `git diff` / `git status` on a busy
// repo take seconds when the disk is contended (8s and 14s on 2026-09-02, a
// 23s loop freeze inside session discovery). Async, sequential: commands on
// one repo contend on index.lock, so parallel would not be faster anyway.
// Git facts for a Claude transcript's conversation. A cloud session whose repo
// has no local checkout still names its GitHub repo, and the server keys team
// sharing on that remote, so the cloud row's repo and branch stand in.
async function transcriptGitInfo(
  projectPath: string | undefined,
  sessionId: string,
): Promise<GitInfo | undefined> {
  const local = projectPath ? await getGitInfo(projectPath) : undefined;
  if (local) return local;
  const cloud = claudeCloudRef?.cloudSessionFor(sessionId);
  return cloud?.remoteUrl
    ? { remoteUrl: cloud.remoteUrl, branch: cloud.gitBranch }
    : undefined;
}

/** The checkout a session's repository is: a worktree's main checkout, a move clone's host checkout, else the toplevel. */
function repoCheckoutRoot(
  commonDir: string | undefined,
  toplevel: string | undefined,
): string | undefined {
  const root = commonDir?.endsWith("/.git") ? commonDir.slice(0, -5) : toplevel;
  return root && checkoutOfMoveClone(root);
}

const GIT_DIFF_CAP = 100_000;

/**
 * Working-tree text bound for the server, where team viewers read it: a Vault
 * value written into a tracked file shows up in the diff, so it goes through
 * redactSecrets like a transcript. The cut comes after redaction, and the text
 * redacted runs a secret's maximum size past the cap, so a value straddling
 * the cut is still replaced whole instead of leaving its first half.
 */
function uploadableGitText(
  text: string | undefined,
  cap = Infinity,
): string | undefined {
  return text
    ? redactSecrets(text.slice(0, cap + SECRET_PAYLOAD_MAX)).slice(0, cap)
    : undefined;
}

function execGitIn(
  projectPath: string,
  args: string,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      "git",
      daemonGitArgs(args.split(" ")),
      {
        cwd: projectPath,
        encoding: "utf-8",
        maxBuffer: 10 * 1024 * 1024,
        timeout: 60_000,
      },
      (err, stdout) => resolve(err ? undefined : String(stdout).trim()),
    );
  });
}

/** Where a checkout sits: its root, its main checkout's root and its origin. Two git calls, no status or diff. */
export async function getGitLocation(projectPath: string): Promise<
  | {
      root: string;
      repoRoot: string | undefined;
      remoteUrl: string | undefined;
    }
  | undefined
> {
  const [paths, remoteUrl] = await Promise.all([
    execGitIn(
      projectPath,
      "rev-parse --show-toplevel --path-format=absolute --git-common-dir",
    ),
    execGitIn(projectPath, "remote get-url origin"),
  ]);
  const [root, commonDir] = paths?.split("\n") ?? [];
  return root
    ? { root, repoRoot: repoCheckoutRoot(commonDir, root), remoteUrl }
    : undefined;
}

export async function getGitInfo(
  projectPath: string,
): Promise<GitInfo | undefined> {
  const execGit = (args: string) => execGitIn(projectPath, args);

  const commitHash = await execGit("rev-parse HEAD");
  if (!commitHash) {
    return undefined;
  }

  const branch = await execGit("rev-parse --abbrev-ref HEAD");
  const location = await getGitLocation(projectPath);
  const remoteUrl = location?.remoteUrl;
  const status = await execGit("status --porcelain");
  const diff = await execGit("diff");
  const diffStaged = await execGit("diff --cached");
  const root = location?.root;
  const repoRoot = location?.repoRoot;

  const worktreeName = managedWorktreeName(projectPath);

  return {
    commitHash,
    branch,
    remoteUrl,
    status: uploadableGitText(status),
    diff: uploadableGitText(diff, GIT_DIFF_CAP),
    diffStaged: uploadableGitText(diffStaged, GIT_DIFF_CAP),
    root,
    repoRoot,
    worktreeName,
    worktreeBranch: worktreeName ? branch : undefined,
    worktreePath: worktreeName ? projectPath : undefined,
  };
}

// The name of the managed worktree a cwd sits in, or undefined for a plain
// checkout. Codex keeps its worktrees OUTSIDE the checkout as
// ~/.codex/worktrees/<hash>/<repo>, and every one of them repeats the repo
// folder, so the hash is the name there; every other layout names the
// worktree by its own folder.
export function managedWorktreeName(projectPath: string): string | undefined {
  const codex = projectPath.match(/\.codex\/worktrees\/([^/]+)\/[^/]+/);
  if (codex) return codex[1];
  const named = projectPath.match(
    /(?:\.codecast\/worktrees|\.claude\/worktrees|\.conductor|\.claude-worktrees\/[^/]+)\/([^/]+)/,
  );
  return named ? named[1] : undefined;
}

// --------------------------------------------------------------------------
// Warm worktree pools
// --------------------------------------------------------------------------
// A worktree create on a real repo costs a checkout plus a full install — 51
// seconds on codecast — and it happens while a human waits for `cast spawn` to
// answer. The pool module builds those trees ahead of time; this is what
// starts it. One maintainer per repo the daemon has actually created a
// worktree in, remembered across restarts, so the pool follows the machine's
// real work instead of every repo it has ever synced. The maintainer sizes
// itself from recent create demand (workspace/pool/demand.ts), so a repo that
// sees one isolated spawn holds no warm trees at all. (ct-49540)

type PoolMaintainerHandle =
  import("./workspace/pool/maintainer.js").PoolMaintainerHandle;

const worktreePoolMaintainers = new Map<string, PoolMaintainerHandle>();

/**
 * Start (once) the warm-pool maintainer for a repo. Only repos that opted in
 * with a workspace manifest get one: without it a worktree create is a bare
 * `git worktree add`, which the pool cannot make faster, and warming would run
 * an auto-detected `install` the repo's owner never asked for.
 */
async function registerWorktreePool(repoRoot: string): Promise<void> {
  if (worktreePoolMaintainers.has(repoRoot)) return;
  try {
    await fs.promises.access(path.join(repoRoot, ".codecast/workspace.toml"));
  } catch {
    return;
  }
  const { startPoolMaintainer } =
    await import("./workspace/pool/maintainer.js");
  if (worktreePoolMaintainers.has(repoRoot)) return; // raced during the import
  worktreePoolMaintainers.set(
    repoRoot,
    startPoolMaintainer({
      repoRoot,
      log: (msg) => log(`[POOL] ${repoRoot}: ${msg}`),
    }),
  );
  log(`[POOL] maintaining warm worktree pool for ${repoRoot}`);
  const known = readDaemonState().worktreePoolRepos ?? [];
  if (!known.includes(repoRoot)) {
    saveDaemonState({ worktreePoolRepos: [...known, repoRoot].slice(-32) });
  }
}

/** Resume the maintainers this daemon ran before its last restart. */
function startWorktreePools(): void {
  for (const repoRoot of readDaemonState().worktreePoolRepos ?? []) {
    void registerWorktreePool(repoRoot).catch(() => {});
  }
}

async function stopWorktreePools(): Promise<void> {
  const handles = [...worktreePoolMaintainers.values()];
  worktreePoolMaintainers.clear();
  await Promise.all(handles.map((h) => h.stop().catch(() => {})));
}

/**
 * Create or attach to a worktree.
 *
 * Two paths:
 *   1. NEW: if .codecast/workspace.toml exists, delegate to the workspace
 *      module (full manifest-driven setup: copy, install, hooks, contract).
 *      Project the resulting Workspace to the legacy WorktreeResult shape.
 *   2. LEGACY: minimal git worktree + .wt-setup-files copy. Preserved
 *      verbatim for repos that haven't opted in.
 *
 * On any failure of the new path, we fall through to the legacy path so the
 * daemon never regresses below pre-integration capability.
 */
async function createWorktree(
  repoRoot: string,
  name: string,
): Promise<WorktreeResult | { error: string }> {
  try {
    return await (
      await import("./execution/owned-worktree.js")
    ).withCliWorktreeClaim(repoRoot, name, async (worktreeHolder) => {
      if (!fs.existsSync(path.join(repoRoot, ".codecast/workspace.toml")))
        return createWorktreeLegacy(repoRoot, name, log);
      void registerWorktreePool(repoRoot).catch(() => {});
      const ws = await import("./workspace/index.js");
      const { workspace } = await ws.acquireWorkspace(repoRoot, name, {
        worktreeHolder,
      });
      if (workspace.state !== "ready")
        return { error: `Workspace ${name} is ${workspace.state}` };
      return ws.toWorktreeResult(workspace);
    });
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function decodeProjectDirName(dirName: string): string {
  const stripped = dirName.startsWith("-") ? dirName.slice(1) : dirName;
  const tokens = stripped.split("-");

  let resolved = "/";
  let i = 0;

  while (i < tokens.length) {
    if (tokens[i] === "") {
      i++;
      continue;
    }
    let matched = false;
    for (let len = tokens.length - i; len >= 1; len--) {
      const candidate = tokens.slice(i, i + len).join("-");
      if (fs.existsSync(path.join(resolved, candidate))) {
        resolved = path.join(resolved, candidate);
        i += len;
        matched = true;
        break;
      }
      if (fs.existsSync(path.join(resolved, "." + candidate))) {
        resolved = path.join(resolved, "." + candidate);
        i += len;
        matched = true;
        break;
      }
    }
    if (!matched) {
      resolved = path.join(resolved, tokens[i]);
      i++;
    }
  }

  return resolved;
}

// A transcript's cwd never changes, so memoize the (small) head read by file.
const transcriptProjectPathCache = new Map<string, string>();

/**
 * Project path for a discovered transcript file. Trusts the cwd recorded INSIDE
 * the transcript over the (lossy, copyable) ~/.claude/projects folder slug — a
 * transcript resumed/copied into a foreign or $HOME dir would otherwise mislabel
 * the conversation (e.g. "/Users/m1"). See pickProjectPath for the rule.
 * `dirName` is the project-dir slug (the folder name).
 */
function resolveTranscriptProjectPath(
  filePath: string,
  dirName: string,
): string {
  const cached = transcriptProjectPathCache.get(filePath);
  if (cached !== undefined) return cached;
  const decodedSlugPath = decodeProjectDirName(dirName);
  let recordedCwd: string | undefined;
  try {
    recordedCwd = extractCwd(readFileHeadLines(filePath));
  } catch {}
  const result = pickProjectPath({
    decodedSlugPath,
    recordedCwd,
    home: process.env.HOME,
  });
  trackKnownValueCwd(recordedCwd ?? result);
  // Only memoize a trustworthy answer: a found cwd, or a slug that resolved to a
  // real non-$HOME project. A not-yet-populated transcript (no cwd line yet)
  // stays re-checkable so a transient guess isn't cached for the session's life.
  if (
    recordedCwd ||
    (decodedSlugPath && decodedSlugPath !== process.env.HOME)
  ) {
    transcriptProjectPathCache.set(filePath, result);
  }
  return result;
}

// Does this session OWN the process that findSessionProcess resolves for it?
//
// "borrowed" for a Codex subagent THREAD, which has no process of its own: it runs
// inside the parent TUI's process, and the parent is what holds the subagent's
// rollout open — precisely what Strategy A2 matches on, so the lookup returns the
// PARENT's pid and tty.
//
// That answer is CORRECT for reaching the agent (they share a terminal, and the
// subagent's permission prompt renders in the parent's pane), so the injection
// paths deliberately do not consult this. It is wrong for the two things that
// treat a pid as property: attributing the subtree to the subagent double-counts
// it in fleet metrics, and reaping the tree on its behalf SIGKILLs the parent TUI
// and every sibling thread.
//
// Three-valued on purpose. "unknown" is not "owned": a rollout can exist on disk
// with its leading session_meta only PARTIALLY written — that record is ~37KB
// because base_instructions embeds the whole system prompt, while Strategy A2
// matches on the path, which exists the instant the file is created. Reading it
// mid-write yields no metadata, and collapsing that to "owned" would authorize a
// SIGKILL during the exact race the guard exists for. Callers choose the safe
// direction for their side: destructive paths fail closed, metrics fail open.
//
export function sessionProcessOwnership(
  sessionId: string,
  opts?: { staleOk?: boolean },
): ProcessOwnership {
  return sessionProcessService().sessionProcessOwnership(sessionId, opts);
}

export async function acquireSessionProcessOwnership(
  sessionId: string,
  signal?: AbortSignal,
): Promise<ProcessOwnership> {
  return (await ensureSessionProcess()).acquireSessionProcessOwnership(
    sessionId,
    signal,
  );
}

export async function classifySharedPidSessions(
  sessionIds: string[],
  signal?: AbortSignal,
): Promise<Set<string>> {
  return (await ensureSessionProcess()).classifySharedPidSessions(
    sessionIds,
    signal,
  );
}

interface ActiveSession {
  sessionId: string;
  conversationId: string;
  projectPath: string;
}

let reconnectAttempt = 0;
const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 30000;

function getReconnectDelay(): number {
  const delay = Math.min(
    BASE_DELAY_MS * Math.pow(2, reconnectAttempt),
    MAX_DELAY_MS,
  );
  reconnectAttempt++;
  return delay;
}

function resetReconnectDelay(): void {
  reconnectAttempt = 0;
}

function normalizeTty(tty: string): string {
  if (tty.startsWith("/dev/")) return tty;
  if (tty.startsWith("ttys")) return `/dev/${tty}`;
  if (tty.match(/^s\d+$/)) return `/dev/tty${tty}`;
  return `/dev/${tty}`;
}

// A remapped conversation keeps its old session id as an alias
// (remapConversationSession), so one conversation can have several cached ids.
// Reverse resolution must return the live resumable binding: a UUID beats a
// dead agent-*/forked-* alias; among same-shape ids the later (newer) wins.
export function preferLiveSessionId(
  prev: string | undefined,
  next: string,
): string {
  if (
    prev !== undefined &&
    CLAUDE_UUID_RE.test(prev) &&
    !CLAUDE_UUID_RE.test(next)
  )
    return prev;
  return next;
}

function buildReverseConversationCache(
  cache: ConversationCache,
): Record<string, string> {
  const reverse: Record<string, string> = {};
  for (const [sessionId, convId] of Object.entries(cache)) {
    reverse[convId] = preferLiveSessionId(reverse[convId], sessionId);
  }
  return reverse;
}

export function findCachedSessionIdForConversation(
  cache: Record<string, string>,
  conversationId: string,
): string | undefined {
  let found: string | undefined;
  for (const [sessionId, convId] of Object.entries(cache)) {
    if (convId === conversationId)
      found = preferLiveSessionId(found, sessionId);
  }
  return found;
}

function detectSessionAgentType(sessionId: string): AgentClientId {
  if (sessionId.startsWith("session-")) return "gemini";
  // staleOk: called from per-tick loops; a type hint from a slightly stale
  // index is fine (the type of an id never changes once its file exists).
  const sessionFile = findSessionFile(sessionId, { staleOk: true });
  return sessionFile?.agentType ?? "claude";
}

/**
 * A delta-synced session's title at creation: a cloud agent's own name for
 * it (its task title) kept over codecast's generated one, else its first prompt's.
 */
function deltaSessionTitle(
  metadata: { title?: string },
  messages: RawMessage[],
  mirror: boolean,
): { title?: string; titleIsCustom?: true } {
  if (mirror && metadata.title)
    return { title: metadata.title, titleIsCustom: true };
  const firstUserMessage = messages.find((msg) => msg.role === "user");
  return {
    title: firstUserMessage ? ingestMessageTitle(firstUserMessage) : undefined,
  };
}

function tryRegisterSessionProcess(
  sessionId: string,
  agentType: AgentClientId,
): void {
  if (!syncServiceRef) return;
  void ensureSessionProcess()
    .then((service) => service.registerOpportunistic(sessionId, agentType))
    .catch(() => {});
}

async function reapOrphanedTmuxClients(): Promise<void> {
  await (await ensureSessionProcess()).reapOrphanedTmuxClients();
}

async function findSessionProcess(
  sessionId: string,
  agentType: AgentClientId = "claude",
): Promise<ClaudeSessionInfo | null> {
  return (await ensureSessionProcess()).findSessionProcess(
    sessionId,
    agentType,
  );
}

async function hookClaimsForPid(pid: number): Promise<HookClaimEntry[]>;
async function hookClaimsForPid(
  pid: number,
  opts: { fresh: true; registryDir?: string },
): Promise<HookClaimEntry[] | null>;
async function hookClaimsForPid(
  pid: number,
  opts?: { fresh: true; registryDir?: string },
): Promise<HookClaimEntry[] | null> {
  const service = await ensureSessionProcess();
  return opts
    ? service.hookClaimsForPid(pid, opts)
    : service.hookClaimsForPid(pid);
}

async function processDeclaredSession(pid: number): Promise<string | null> {
  return (await ensureSessionProcess()).processDeclaredSession(pid);
}

async function psSnapshotLines(args: string[]): Promise<string[]> {
  return (await ensureSessionProcess()).psSnapshotLines(args);
}

// Session-control commands (escape / rewind / send_keys) must act on the SAME
// pane a message injection lands in, so they resolve through the delivery
// resolver first and only then fall back to the pid -> tty -> pane scan. On
// 2026-08-28 an escape resolved by the tty scan alone missed the cached pane,
// fell back to SIGINT on the claude pid, and cancelled the turn a message had
// started 400ms earlier (the web then showed "hasn't reached the agent").
async function resolveSessionCommandPane(
  conversationId: string,
  sessionId: string,
  agentType: AgentClientId,
): Promise<{ tmuxTarget: string | null; proc: ClaudeSessionInfo | null }> {
  const live = await resolveLiveTmuxTarget(
    conversationId,
    sessionId,
    agentType,
  );
  if (live.tmuxTarget) {
    const target = live.tmuxTarget.includes(":")
      ? live.tmuxTarget
      : `${live.tmuxTarget}:0.0`;
    if (validateTmuxTarget(target))
      return { tmuxTarget: target, proc: live.proc };
  }
  const proc = live.proc ?? (await findSessionProcess(sessionId, agentType));
  if (!proc) return { tmuxTarget: null, proc: null };
  const tmuxTarget = await findTmuxPaneForTty(proc.tty);
  return {
    tmuxTarget:
      tmuxTarget && validateTmuxTarget(tmuxTarget) ? tmuxTarget : null,
    proc,
  };
}

async function findTmuxPaneForTty(
  tty: string,
  candidates: string[] = [],
): Promise<string | null> {
  if (!hasTmux()) return null;
  const normalizedTty = normalizeTty(tty);
  for (const candidate of [...new Set(candidates), undefined]) {
    try {
      const selector = candidate ? ["-t", candidate] : ["-a"];
      const { stdout } = await tmuxExec(
        [
          "list-panes",
          ...selector,
          "-F",
          "#{pane_tty} #{session_name}:#{window_index}.#{pane_index}",
        ],
        candidate ? { timeout: 3000, killSignal: "SIGKILL" } : undefined,
      );
      for (const line of stdout.trim().split("\n")) {
        const [paneTty, target] = line.split(" ");
        if (paneTty === normalizedTty && target) return target;
      }
    } catch {}
  }
  return null;
}

import {
  autoDenyDeadline,
  extractAssistantProseAbovePrompt,
  parseInteractivePrompt,
  spendLimitDialogBanner,
  usageLimitMenuBanner,
} from "./interactivePrompt.js";
import { daemonGitArgs } from "./daemon-git.js";
export {
  autoDenyDeadline,
  extractAssistantProseAbovePrompt,
  limitDialogOnPane,
  menuFooterBelowOptions,
  parseInteractivePrompt,
  parseSelectDialog,
  spendLimitDialogBanner,
  usageLimitMenuBanner,
} from "./interactivePrompt.js";

// A real AskUserQuestion's full tool_input (every question, header, option label AND
// description, multiSelect) is handed to us by the PreToolUse/PermissionRequest hook —
// the one place it exists while the turn is buffered. The hook drops it in a per-session
// sidecar (codecast-status.sh) because it's too large to ride the status URL. Read it so
// the card is full-fidelity instead of a box-art-stripped scrape. Stale files (>5min, or
// from a prior question) are ignored; the live menu's question is the cross-check.
function readAskUserQuestionInput(
  sessionId: string,
): { questions: any[] } | null {
  if (!isSafeStatusSessionId(sessionId)) return null;
  try {
    const p = path.join(ASK_INPUT_DIR, `${sessionId}.json`);
    const stat = fs.statSync(p);
    return parseAskInputSidecar(
      fs.readFileSync(p, "utf8"),
      stat.mtimeMs,
      Date.now(),
    );
  } catch {}
  return null;
}

const keystrokeInference = createKeystrokeInference({
  readBaseline: (sessionId) => {
    const status = lastSentAgentStatus.get(sessionId);
    if (!status) return null;
    return {
      status,
      statusSentAt: lastAgentStatusSentAt.get(sessionId) ?? 0,
      turnStartedAt: turnStartedAt.get(sessionId) ?? 0,
      agentType: detectSessionAgentType(sessionId),
    };
  },
  isAwaitingQuestion: (sessionId) => awaitingAskUserQuestion.has(sessionId),
  readOptionCount: async (sessionId) =>
    singleSelectOptionCount(
      (await readAskInputSidecar(ASK_INPUT_DIR, sessionId, Date.now()))
        ?.questions,
    ),
  writeInterrupted: (sessionId) => {
    const convId = conversationCacheRef?.[sessionId];
    if (!convId || !syncServiceRef) return;
    log(
      `[INFER] Interrupt keystroke ended session ${sessionId.slice(0, 8)}'s turn; no hook arrived in ${INTERRUPT_SETTLE_MS}ms`,
    );
    sendAgentStatus(
      syncServiceRef,
      convId,
      sessionId,
      "idle",
      undefined,
      undefined,
      true,
    );
  },
  writeQuestionAnswered: (sessionId) => {
    const convId = conversationCacheRef?.[sessionId];
    if (!convId || !syncServiceRef) return;
    awaitingAskUserQuestion.delete(sessionId);
    const restored = preAskUserQuestionStatus.get(sessionId) ?? "working";
    preAskUserQuestionStatus.delete(sessionId);
    log(
      `[INFER] Session ${sessionId.slice(0, 8)} answered its question; restoring ${restored}`,
    );
    sendAgentStatus(
      syncServiceRef,
      convId,
      sessionId,
      restored,
      undefined,
      undefined,
      true,
    );
  },
  log,
});

async function sessionIdForTmuxTarget(target: string): Promise<string | null> {
  const normalized = target.includes(":") ? target : `${target}:0.0`;
  for (const [sessionId, cached] of sessionProcessCache) {
    if (cached.tmuxTarget === normalized) return sessionId;
  }
  const [name, pane] = normalized.split(":");
  if (pane !== "0.0") return null;
  return (
    (await getTmuxSessionOption(name, "@codecast_session_id"))?.trim() || null
  );
}

function observePaneInput(target: string, bytes: ArrayLike<number>): void {
  const intent = classifyInputBytes(bytes);
  if (!intent) return;
  const name = target.split(":")[0];
  if (!name || !isManagedTmuxName(name)) return;
  void (async () => {
    const sessionId = await sessionIdForTmuxTarget(target);
    if (sessionId && isSafeStatusSessionId(sessionId))
      await keystrokeInference.observeInput(sessionId, intent);
  })().catch((err) =>
    log(
      `[INFER] input observation failed for ${target}: ${err instanceof Error ? err.message : String(err)}`,
    ),
  );
}

function observeSessionInput(sessionId: string, intent: InputIntent): void {
  void keystrokeInference
    .observeInput(sessionId, intent)
    .catch((err) =>
      log(
        `[INFER] input observation failed for ${sessionId.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
}

// Retire a previously-emitted synthetic prompt card: sync a tool_result for its
// tool_use so every client stops rendering an open, answerable question. A real
// AskUserQuestion is closed by the CLI's own JSONL flush, but a scraped TUI menu
// (a /model confirmation, a trust dialog) resolves invisibly — answered by
// injected keys, dismissed in the terminal, or blown away by a queued delivery's
// Enter — and nothing else ever writes its tool_result. Without this, the card
// stays open in the conversation forever and a late click fires keys into
// whatever the pane shows by then. The daemon emitted the card, so the daemon
// owns its whole lifecycle. No-op when nothing synthetic is on record (real-AUQ
// deferrals and limit banners never set an interactive-prompt uuid).
// The uuid to emit for a freshly detected menu: content-deterministic, but a
// menu already closed once (tool_result synced) mints a suffixed id — the
// upsert would otherwise revive the old row, whose tool_result makes the new
// card render pre-answered. Racing callers agree on the suffix because the
// count only moves on a close. Exported for tests.
export function nextSyntheticPromptUuid(baseUuid: string): string {
  const closedCount = closedSyntheticPrompts.get(baseUuid) ?? 0;
  return closedCount > 0 ? `${baseUuid}-r${closedCount}` : baseUuid;
}

// Exported for tests.
export async function closeSyntheticPrompt(
  sessionId: string,
  conversationId: string,
  syncService: SyncService,
  resolution: string,
): Promise<void> {
  const promptUuid = lastEmittedSyntheticPrompt.get(sessionId);
  if (!promptUuid || !promptUuid.startsWith("interactive-prompt-")) return;
  lastEmittedSyntheticPrompt.delete(sessionId);
  const base = promptUuid.replace(/-r\d+$/, "");
  closedSyntheticPrompts.set(base, (closedSyntheticPrompts.get(base) ?? 0) + 1);
  try {
    await syncService.addMessages({
      conversationId,
      messages: [
        {
          messageUuid: `${promptUuid}-closed`,
          role: "human" as const,
          content: "",
          timestamp: Date.now(),
          toolResults: [{ toolUseId: promptUuid, content: resolution }],
        },
      ],
    });
    log(`Closed synthetic prompt for ${sessionId.slice(0, 8)}: ${resolution}`);
  } catch (err) {
    log(
      `Failed to close synthetic prompt for ${sessionId.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function checkForInteractivePrompt(
  tmuxTarget: string,
  sessionId: string,
  conversationId: string,
  syncService: SyncService,
  delayMs = 2000,
): Promise<void> {
  if (pendingInteractivePrompts.has(sessionId)) {
    log(
      `Skipping prompt check: pending prompt exists for ${sessionId.slice(0, 8)}`,
    );
    return;
  }

  await new Promise((resolve) => setTimeout(resolve, delayMs));

  // The pane verdict below may run the synchronous open task scan (a settle
  // goes through resolveTurnEndStatus). Prime it off the loop first, and
  // before the capture so the pane snapshot is fresh after the yield. After a
  // restart this is the read that would otherwise cover the whole transcript
  // on the loop, once per recovered session, inside the boot scan.
  const file = findSessionFile(sessionId, { staleOk: true });
  if (file?.agentType === "claude")
    await primeOpenTaskScan(file.path, sessionId);

  try {
    // -200 (vs the old -50): a long reasoning block above the menu must stay in the
    // capture so extractAssistantProseAbovePrompt can recover the full prose. The menu
    // sits at the bottom either way, so parseInteractivePrompt is unaffected.
    const { stdout: paneContent } = await tmuxExec([
      "capture-pane",
      "-p",
      "-J",
      "-t",
      tmuxTarget,
      "-S",
      "-200",
    ]);
    const prompt = parseInteractivePrompt(paneContent);
    if (!prompt) {
      log(
        `No interactive prompt found in ${tmuxTarget} for session ${sessionId.slice(0, 8)}`,
        "debug",
      );
      // Backstop: with no blocking prompt on screen, the live pane is the ground
      // truth for whether this agent is idle or working. Correct a latched status
      // (a lost lifecycle hook, or one wiped by a daemon restart) before returning.
      // This runs both periodically (heartbeatHealthCheck) and right after a warm
      // restart (the recovered-session scan), so a stale "working" can't persist.
      reconcileStatusFromPane(
        paneContent,
        sessionId,
        conversationId,
        syncService,
      );
      return;
    }

    log(
      `Interactive prompt detected in session ${sessionId.slice(0, 8)}: "${prompt.question}" with ${prompt.options.length} options (confirmation=${!!prompt.isConfirmation})`,
    );

    // An agent's login screen is not a question: its options start a browser
    // login on this machine that nobody at a card can finish. Delivery holds
    // with the login step (signedOutError); no card.
    if (isAgentLoginScreen(paneContent)) {
      log(
        `Session ${sessionId.slice(0, 8)} is at its agent's login screen; no card`,
      );
      return;
    }
    // Codex's update menu is the agent's own startup banner, not a question.
    // A card for it held every message behind it, and its first option runs a
    // global package install. Escape skips it, as ensureTmuxReady does.
    if (isCodexUpdateDialog(paneContent)) {
      await tmuxExec(["send-keys", "-t", tmuxTarget, "Escape"]);
      log(`Dismissed Codex update menu in ${tmuxTarget} (Escape, never Enter)`);
      return;
    }

    // Codex's working-directory picker is a launch artifact (see
    // isResumeCwdPicker), answered here rather than minted as a card the user
    // would have to clear on every resume.
    if (isResumeCwdPicker(prompt.question)) {
      await answerResumeCwdPicker(tmuxTarget, paneContent);
      return;
    }

    // The spend-limit interstitial is a limit park, not a question: emit the
    // canonical limit banner (see spendLimitDialogBanner) instead of a scraped
    // card whose "Continue" would confirm a billing action. The banner message
    // is what stamps pending_api_error_kind="limit" server-side, so the blocked
    // badge and the auto-switch check fire exactly as for a CLI-written banner.
    // Both costumes of the park: the unnumbered spend dialog (a confirmation)
    // and the numbered usage-limit menu. Neither is a question, so neither may
    // become a card — the menu variant reaches here as an ordinary prompt and
    // would otherwise be minted with billing actions as its options.
    {
      const limitBanner = prompt.isConfirmation
        ? spendLimitDialogBanner(paneContent)
        : usageLimitMenuBanner(
            paneContent,
            prompt.options.map((o) => o.label),
          );
      if (limitBanner) {
        const now = Date.now();
        const digest = createHash("sha256")
          .update(limitBanner)
          .digest("hex")
          .slice(0, 12);
        // Hour-bucketed uuid: the same park re-detected upserts one row, while a
        // fresh park later (after resumed turns superseded the first banner)
        // still re-emits instead of being swallowed by the re-emit guard.
        const bannerUuid = `limit-dialog-${sessionId}-${digest}-${Math.floor(now / 3_600_000)}`;
        if (lastEmittedSyntheticPrompt.get(sessionId) === bannerUuid) return;
        pendingInteractivePrompts.set(sessionId, {
          timestamp: now,
          options: prompt.options,
          isConfirmation: !!prompt.isConfirmation,
        });
        // If the CLI already wrote its own limit banner for this park (it does
        // when the limit cuts a turn mid-flight), that banner syncs via the
        // watcher and is the park signal — suppressing the card is the whole
        // job. Emitting here too would stack a duplicate banner card.
        const jsonlPath = findSessionJsonlPath(sessionId);
        let cliBannerSynced = false;
        try {
          cliBannerSynced =
            !!jsonlPath &&
            jsonlTailEndsWithLimitBanner(readFileTailSync(jsonlPath, 65536));
        } catch {}
        if (cliBannerSynced) {
          lastEmittedSyntheticPrompt.set(sessionId, bannerUuid);
          log(
            `Limit dialog parked ${sessionId.slice(0, 8)} (${prompt.isConfirmation ? "spend" : "usage"}) — CLI banner already in JSONL, suppressed scraped card`,
          );
          return;
        }
        await syncService.addMessages({
          conversationId,
          messages: [
            {
              messageUuid: bannerUuid,
              role: "assistant" as const,
              content: limitBanner,
              timestamp: now,
            },
          ],
        });
        lastEmittedSyntheticPrompt.set(sessionId, bannerUuid);
        log(
          `Limit dialog parked ${sessionId.slice(0, 8)} (${prompt.isConfirmation ? "spend" : "usage"}) — emitted limit banner instead of a scraped card`,
        );
        return;
      }
    }

    if (
      prompt.isConfirmation &&
      /allow|approve|permission|proceed/i.test(prompt.question)
    ) {
      const { registeredUnfencedApproval } =
        await import("./execution/approval-decision-client.js");
      if (registeredUnfencedApproval(conversationId)?.channel === "structured")
        return;
      await tmuxExec(["send-keys", "-t", tmuxTarget, "Escape"]);
      log(
        `Declined unclassified terminal permission for ${sessionId.slice(0, 8)}`,
      );
      return;
    }

    // If this live menu is a real AskUserQuestion tool call, its tool_use is already
    // in the JSONL and the file watcher syncs it as a full-fidelity card. Emitting a
    // scraped card here would be a degraded duplicate, so defer to that path — it also
    // sets the pending-prompt guard and the permission_blocked status.
    //
    // The tool_use write can lag the on-screen render by a beat, and the heartbeat
    // path calls us with delayMs=0, so a single point-in-time check can read the
    // JSONL *before* the flush lands and wrongly fall through to a scraped card
    // (this is how the "Disk headroom" poll shipped a garbled card). Poll briefly so
    // the deferral wins the flush race. A genuine non-JSONL menu (e.g. the `--model`
    // picker) never gains a pending tool_use, so it just costs this short settle.
    // A confirmation or an unnumbered select list is the terminal's own dialog,
    // never the agent's AskUserQuestion: no JSONL card to defer to, no agent
    // prose buffered above it, no hook sidecar describing it.
    const terminalDialog = !!(prompt.isConfirmation || prompt.unnumbered);
    if (!terminalDialog) {
      for (let attempt = 0; attempt < 4; attempt++) {
        if (sessionHasPendingAskUserQuestion(sessionId)) {
          log(
            `Deferring to JSONL AskUserQuestion card for ${sessionId.slice(0, 8)} (skipping scraped duplicate)`,
          );
          return;
        }
        if (attempt < 3) await new Promise((r) => setTimeout(r, 500));
      }
    }

    const now = Date.now();
    const deniesAt = autoDenyDeadline(paneContent, now) ?? undefined;
    pendingInteractivePrompts.set(sessionId, {
      timestamp: now,
      options: prompt.options,
      isConfirmation: prompt.isConfirmation,
      deniesAt,
    });

    // Content-deterministic id: the same prompt detected by racing callers
    // upserts to one server row instead of N duplicate poll cards. A menu we
    // already CLOSED once (answered or dismissed, tool_result synced) must mint
    // a fresh uuid though — the upsert would revive the old row, whose existing
    // tool_result makes the new card render pre-answered. The close count keeps
    // racing callers agreeing on the same suffixed id.
    const promptUuid = nextSyntheticPromptUuid(
      interactivePromptMessageUuid(
        sessionId,
        prompt,
        sessionPromptAnchor(sessionId),
      ),
    );

    // Don't re-emit (and re-surface) a synthetic prompt we already emitted for this
    // session — a re-rendered blocking menu after a heartbeat guard-clear is the same
    // prompt, not a new one. Distinct prompts have distinct uuids and still emit.
    if (lastEmittedSyntheticPrompt.get(sessionId) === promptUuid) {
      log(
        `Skipping re-emit of identical synthetic prompt for ${sessionId.slice(0, 8)}`,
      );
      return;
    }

    // The assistant's reasoning that motivates this question is buffered out of the
    // JSONL until answered, so scrape it off the pane — without it the web user can't
    // judge the question. Empty for confirmations / bare slash menus (no preceding prose).
    // A dialog raised between turns (a background agent's permission ask) sits under
    // the previous turn's prose, which the JSONL already holds: posting it again
    // repeats that message in the transcript.
    // Antigravity writes each step to its transcript before the next one paints,
    // so its ask_question call and everything above it are already synced; its
    // pane rows ("Ran 17 commands … (ctrl+o to expand)") are TUI chrome, and
    // scraping them posted that chrome once per question (jx79syt, 2026-11-22).
    const scraped =
      terminalDialog || file?.agentType === "antigravity"
        ? ""
        : extractAssistantProseAbovePrompt(paneContent);
    const prose =
      scraped && !sessionJsonlHasAssistantProse(sessionId, scraped)
        ? scraped
        : "";

    // Prefer the hook's full tool_input (option descriptions + headers + multiSelect,
    // which the box-art-stripped scrape loses) when it's for THIS question; else fall
    // back to the scrape. Both self-correct to the real JSONL card once answered.
    const sidecar = terminalDialog ? null : readAskUserQuestionInput(sessionId);
    const questions = resolveInteractiveQuestions(prompt, sidecar);
    if (prose)
      log(
        `Recovered ${prose.length} chars of buffered prose for ${sessionId.slice(0, 8)}'s question`,
      );

    await syncService.addMessages({
      conversationId,
      messages: [
        // Prose as its OWN message just before the card, so it renders ABOVE the question
        // (the order the terminal shows, and the order the real JSONL messages take once
        // flushed) instead of below it. The "…-prose" uuid still begins with
        // "interactive-prompt-", so the same client dedup that drops the scraped card on
        // answer sweeps this too — and if the session dies unanswered, the reasoning is
        // preserved rather than lost with the buffer.
        ...(prose
          ? [
              {
                messageUuid: `${promptUuid}-prose`,
                role: "assistant" as const,
                content: prose,
                timestamp: now - 1,
              },
            ]
          : []),
        {
          messageUuid: promptUuid,
          role: "assistant" as const,
          content: "",
          timestamp: now,
          toolCalls: [
            {
              id: promptUuid,
              name: "AskUserQuestion",
              input: { questions, ...(deniesAt !== undefined && { deniesAt }) },
            },
          ],
        },
      ],
    });

    lastEmittedSyntheticPrompt.set(sessionId, promptUuid);
    log(
      `Synced interactive prompt as AskUserQuestion for session ${sessionId.slice(0, 8)}`,
    );
  } catch (err) {
    log(
      `Interactive prompt check failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function answerResumeCwdPicker(
  target: string,
  paneText: string,
): Promise<void> {
  const keys = planResumeCwdPickerKeys(paneText);
  log(
    `Answering Codex working-directory picker in ${target} (${keys.join("+")})`,
  );
  for (const key of keys) await tmuxExec(["send-keys", "-t", target, key]);
  await new Promise((resolve) => setTimeout(resolve, 800));
}

function reconcileStatusFromPane(
  paneContent: string,
  sessionId: string,
  conversationId: string,
  syncService: SyncService,
): void {
  if (isSupersededAppServerSession(sessionId, conversationId)) return;
  // The claude-chrome classifier below cannot read GLYPHLESS_PROMPT_CLIENTS
  // panes — worse than "unknown" for grok, whose ❯ composer stays visible for
  // the whole turn while its busy chrome (header spinner, "Esc:cancel",
  // "[stop]") sits OUTSIDE the live region: a mid-turn grok pane classifies
  // "idle" here and this backstop would settle a working session every health
  // check, flapping against the sync path's "working". These clients' turn
  // state is transcript-driven instead (processTranscriptDeltaSession /
  // processOpencodeSession classify the tail on every sync), so skipping the
  // pane is a no-op, not a gap. pi/opencode already no-op'd here ("unknown");
  // this makes the exclusion explicit and safe for glyphed liars.
  if (GLYPHLESS_PROMPT_CLIENTS.has(detectSessionAgentType(sessionId))) return;
  const state = classifyTmuxLiveState(extractTmuxLiveRegion(paneContent));
  const stored = lastSentAgentStatus.get(sessionId);
  let target = paneReconcileTarget(state, stored);
  if (!target) return;
  // A pane-confirmed settle goes through the same verdict as a Stop hook, so a
  // turn whose hook was lost still lands on its declared / inferred status.
  if (target === "idle") target = resolveTurnEndStatus(sessionId);
  if (target === stored) {
    // Unchanged status: send only to publish a report that moved; otherwise
    // nothing (the heartbeat keeps an unchanged report vouched for).
    if (pendingOpenTasksChanged(sessionId)) {
      sendAgentStatus(syncService, conversationId, sessionId, target);
    } else {
      pendingOpenTaskReports.delete(sessionId);
    }
    return;
  }
  log(
    `[STATUS-PANE-RECONCILE] ${sessionId.slice(0, 8)} stored=${stored ?? "none"} pane=${state} -> ${target}`,
  );
  sendAgentStatus(syncService, conversationId, sessionId, target);
}

export { openTaskStart } from "./backgroundTaskStart.js";
export {
  openTaskStartId,
  scanOpenBackgroundTasks,
  type OpenTaskInfo,
  type OpenTaskTimes,
} from "./backgroundTaskScan.js";
export { parseProcessTable };
// The pid behind a session, from the discovery cache; undefined until found.
// Checks registry supersession first: the open-task process check runs off
// this pid, and a stale one condemns every LIVE watcher the session's real
// process armed — collapsing a genuine "waiting" park into needs_input.
// Undefined (superseded, not yet rediscovered) fails toward "alive": exactly
// the lenient bias verifyOpenTasks wants.
function agentProcessPid(sessionId: string): number | undefined {
  if (dropSupersededProcessCacheEntry(sessionId)) return undefined;
  return sessionProcessCache.get(sessionId)?.pid;
}
// The agent process's start for a session, from the resource sampler's last
// report (ps etime → startedAt); undefined until the first sample or off
// darwin, in which case the restart fence simply doesn't apply.
function agentProcessStartedAt(sessionId: string): number | undefined {
  return lastReportedMetrics.get(sessionId)?.agentStartedAt;
}
bindAgentProcessLookup({
  pid: agentProcessPid,
  startedAt: agentProcessStartedAt,
});
const tmuxTargetLocks = new Map<string, Promise<void>>();
const TMUX_LOCK_WAIT_MS = 60_000;

async function withTmuxLock<T>(
  target: string,
  fn: () => Promise<T>,
): Promise<T> {
  const baseTarget = target.split(":")[0];
  const start = Date.now();
  while (tmuxTargetLocks.has(baseTarget)) {
    const parking = [...hibernationInFlight.values()].find(
      (park) => park.done === tmuxTargetLocks.get(baseTarget),
    );
    if (parking) parking.cancel();
    const elapsed = Date.now() - start;
    if (elapsed >= TMUX_LOCK_WAIT_MS) {
      if (
        [...hibernationInFlight.values()].some(
          (park) => park.done === tmuxTargetLocks.get(baseTarget),
        )
      ) {
        throw new Error("Hibernation still owns this tmux target");
      }
      throw new Error(
        `AGENT_STDIN_NOT_READY: earlier delivery still owns ${baseTarget}`,
      );
    }
    const existing = tmuxTargetLocks.get(baseTarget);
    if (!existing) break;
    // Race the held lock against a short slice so the elapsed check runs even if
    // the holder never resolves.
    await Promise.race([
      existing,
      new Promise<void>((r) =>
        setTimeout(r, Math.min(1000, TMUX_LOCK_WAIT_MS - elapsed)),
      ),
    ]);
  }
  let resolve: () => void;
  const lock = new Promise<void>((r) => {
    resolve = r;
  });
  tmuxTargetLocks.set(baseTarget, lock);
  try {
    return await fn();
  } finally {
    // Only delete if we still own the slot — a forced release may have replaced us
    // with a successor whose entry must not be removed by our finally.
    if (tmuxTargetLocks.get(baseTarget) === lock) {
      tmuxTargetLocks.delete(baseTarget);
    }
    resolve!();
  }
}

/**
 * The pane pids `target` names: one pane for a `session:window.pane` target,
 * every pane of the session for a bare session name. Plain `list-panes -t
 * <session>` lists only the session's CURRENT window, so an agent in a pane of
 * any other window looked unreachable and was resumed a second time beside the
 * live one (a user's `littlebird:2.1` while they were looking at window 1).
 */
async function targetPanePids(target: string): Promise<number[]> {
  const args = target.includes(":")
    ? ["display-message", "-p", "-t", target, "#{pane_pid}"]
    : ["list-panes", "-s", "-t", target, "-F", "#{pane_pid}"];
  const { stdout } = await tmuxExec(args, {
    timeout: 3000,
    killSignal: "SIGKILL",
  });
  return stdout
    .split("\n")
    .map((s) => parseInt(s.trim(), 10))
    .filter(Number.isInteger);
}

/**
 * Does this pane still hold an agent? The answer is a LivenessVerdict, so the
 * uncertain cases stay uncertain instead of being rounded down to death.
 *
 * `exited` is the only answer that authorizes tearing the pane down, and it
 * takes positive evidence: the pane is demonstrably there, and nothing
 * agent-shaped runs under it. A failed tmux probe, an unreadable process tree, a
 * pane pid we could not parse, a machine with no tmux at all — all
 * `unverifiable`, because killing a live pane on a transient hiccup is the
 * expensive mistake. A missing pane is handled by the callers that recreate it,
 * and must never be reported as "alive but empty".
 *
 * This is the check that makes recovery total. Pane TEXT can only be classified
 * against shapes we have already seen, so `classifyTmuxLiveState` will always
 * have an unknown case; process liveness has no vocabulary to fall outside of.
 */
async function panePresenceVerdict(target: string): Promise<LivenessVerdict> {
  if (!target || !hasTmux()) return "unverifiable";
  return verdictFromProbe(async () => {
    const panePids = await targetPanePids(target);
    if (panePids.length === 0) return "unverifiable";
    return panePresenceFromProcesses(
      panePids,
      await snapshotProcessTableAsync({ timeout: 3000 }),
    );
  });
}

export async function assertResumePaneReplaceable(
  target: string,
  deps = { exec: tmuxExec, presence: panePresenceVerdict },
): Promise<void> {
  try {
    await deps.exec(["has-session", "-t", target], {
      timeout: 3000,
      killSignal: "SIGKILL",
    });
  } catch (error) {
    if (
      /can't find session|no such session|session not found|no server running|No such file or directory/i.test(
        String(error),
      )
    )
      return;
    throw new Error(
      `AGENT_STDIN_NOT_READY: cannot verify ${target}: ${String(error)}`,
    );
  }
  if ((await deps.presence(target)) !== "exited")
    throw new Error(
      `AGENT_STDIN_NOT_READY: refusing to replace ${target} without proof the agent exited`,
    );
}

/**
 * Is `pid` reachable through `target`'s pane — that is, is the pane's shell one
 * of its ancestors? The verdict is about the ROUTE: `live` when the pane can
 * reach the process, `exited` when the process has demonstrably left the pane's
 * tree (an orphan reparented to init has `1` as its whole chain, so it can never
 * match a pane), `unverifiable` for every question we could not ask.
 *
 * Walks UP from the process rather than down from the pane: the chain is short
 * and bounded, and it answers the question directly.
 *
 * Only `exited` authorizes reaping the orphan, and that is deliberate. Acting on
 * a broken `ps` read would discard a perfectly good route to a live agent, which
 * is the more expensive mistake: the orphan case is rare, a broken ps read is not.
 */
async function paneRouteVerdict(
  target: string,
  pid: number,
): Promise<LivenessVerdict> {
  if (!target || !hasTmux() || !Number.isInteger(pid)) return "unverifiable";
  return verdictFromProbe(async () => {
    const panePids = new Set(await targetPanePids(target));
    if (panePids.size === 0) return "unverifiable";
    let cur = pid;
    for (let hop = 0; hop < 12 && cur > 1; hop++) {
      if (panePids.has(cur)) return "live";
      const { stdout: out } = await execAsync(
        `ps -o ppid= -p ${cur} 2>/dev/null`,
        { timeout: 3000, killSignal: "SIGKILL" },
      );
      const parent = parseInt(out.trim(), 10);
      if (!Number.isInteger(parent) || parent === cur) return "unverifiable";
      cur = parent;
    }
    return "exited";
  });
}

/**
 * Clean up an agent process that no pane can reach any more.
 *
 * Such a process is pure cost: it cannot be talked to, and it keeps holding the
 * tty that makes `ps` lookups resolve to a pane which can no longer drive it.
 * The one in ct-48187 sat at ~45% of a core for forty minutes.
 *
 * Killing the WRONG process here is a mistake this codebase has already paid for
 * once: a Codex subagent resolves to its PARENT's pid, so reaping on the
 * subagent's behalf SIGKILLs the parent TUI and every sibling thread. So all four
 * conditions must hold independently:
 *
 *   1. the caller established that the pane is not an ancestor of the pid,
 *   2. it is orphaned to init — a process with a living parent is somebody's
 *      child and not ours to collect,
 *   3. its argv names THIS session, which a borrowed parent pid never does,
 *   4. the session positively OWNS its process (planSessionTeardown refuses on
 *      "unknown" rather than guessing).
 *
 * Any doubt skips the reap. Skipping costs one stray process; guessing wrong
 * kills a live agent somebody is talking to.
 */
const orphanReaperIo = {
  identity: async (pid: number, sessionId: string) => {
    const { stdout } = await _execFileAsync(
      "ps",
      ["-ww", "-p", String(pid), "-o", "lstart=,uid=,ppid=,command="],
      { timeout: 3000, env: { ...process.env, LC_ALL: "C" } },
    );
    return parseOrphanProcessIdentity(stdout, sessionId, process.getuid?.());
  },
  claims: (pid: number) => hookClaimsForPid(pid, { fresh: true }),
  processes: () => snapshotProcessTableAsync({ timeout: 3000 }),
  panes: () =>
    tmuxExec(["list-panes", "-a", "-F", "#{pane_pid}"], { timeout: 3000 }),
  conversationId: (sessionId: string) => conversationCacheRef?.[sessionId],
  signal: (pid: number) => {
    process.kill(pid, "SIGKILL");
  },
};

async function reapOrphanedAgent(
  sessionId: string,
  pid: number,
  pane: string,
  signal?: AbortSignal,
): Promise<void> {
  if (
    !Number.isSafeInteger(pid) ||
    pid <= 1 ||
    pid === process.pid ||
    !validateTmuxTarget(pane)
  )
    return;
  const conversationId = orphanReaperIo.conversationId(sessionId);
  if (!conversationId || hibernationInFlight.has(sessionId) || signal?.aborted)
    return;
  const home = process.env.HOME;
  const cachedPane = resumeSessionCache.get(sessionId);
  const resumedAt = lastResumeAt.get(sessionId);
  const status = lastSentAgentStatus.get(sessionId);
  const commands = JSON.stringify([
    [...processedCommandIds],
    [...processedPollCommandIds],
  ]);
  const targets = [
    ...new Set([pane, pane.split(":")[0], `=${pane.split(":")[0]}`]),
  ];
  if (targets.some((target) => tmuxTargetLocks.has(target))) return;
  const abort = new AbortController();
  let release!: () => void;
  let revoke!: () => void;
  const revoked = new Promise<void>((resolve) => {
    revoke = resolve;
  });
  const reservation: HibernationReservation = {
    done: new Promise<void>((resolve) => {
      release = resolve;
    }),
    cancelled: false,
    committing: false,
    cancel: () => {
      reservation.cancelled = true;
      abort.abort();
      revoke();
    },
  };
  const unchanged = () =>
    !reservation.cancelled &&
    !signal?.aborted &&
    hibernationInFlight.get(sessionId) === reservation &&
    targets.every(
      (target) => tmuxTargetLocks.get(target) === reservation.done,
    ) &&
    home === process.env.HOME &&
    orphanReaperIo.conversationId(sessionId) === conversationId &&
    resumeSessionCache.get(sessionId) === cachedPane &&
    lastResumeAt.get(sessionId) === resumedAt &&
    lastSentAgentStatus.get(sessionId) === status &&
    !restartingSessionIds.has(sessionId) &&
    !pendingAgentSwitches.has(conversationId) &&
    heldClaimCount() === 0 &&
    commands ===
      JSON.stringify([
        [...processedCommandIds],
        [...processedPollCommandIds],
      ]) &&
    !productionHibernationIo.deliveryActive(sessionId, conversationId);
  hibernationInFlight.set(sessionId, reservation);
  for (const target of targets) tmuxTargetLocks.set(target, reservation.done);
  signal?.addEventListener("abort", reservation.cancel, { once: true });
  const deadline = setTimeout(
    reservation.cancel,
    HIBERNATION_ATTEMPT_TIMEOUT_MS,
  );
  const work = Promise.resolve()
    .then(async () => {
      if (!unchanged()) return;
      const initial = await orphanReaperIo.identity(pid, sessionId);
      if (!initial || !unchanged()) return;
      if (
        !planSessionTeardown(
          await acquireSessionProcessOwnership(sessionId, abort.signal),
        ).reapPidTree ||
        !unchanged()
      )
        return;
      const generation = sessionFileIndexGeneration;
      const current = () =>
        unchanged() &&
        sessionFileIndexReady &&
        generation === sessionFileIndexGeneration;
      const sameIdentity = async () =>
        JSON.stringify(await orphanReaperIo.identity(pid, sessionId)) ===
          JSON.stringify(initial) && current();
      if (!(await sameIdentity())) return;
      const observedAt = performance.now();
      const [claims, procs, { stdout }] = await Promise.all([
        orphanReaperIo.claims(pid),
        orphanReaperIo.processes(),
        orphanReaperIo.panes(),
      ]);
      if (!claims || !current()) return;
      if (
        judgeProcessIdentity({
          sessionId,
          argvId: sessionId,
          claims,
          processStartSec: initial.startSec,
        }).verdict !== "owned"
      )
        return;
      const newest = claims.reduce(
        (latest, claim) => Math.max(latest, claim.ts),
        -Infinity,
      );
      if (
        claims.some(
          (claim) =>
            claim.ts >= initial.startSec - 5 &&
            claim.ts === newest &&
            claim.sessionId !== sessionId,
        )
      )
        return;
      const root = procs.find((proc) => proc.pid === pid);
      if (
        !root ||
        root.ppid !== 1 ||
        root.uid !== initial.uid ||
        root.command !== initial.command ||
        descendantRows(procs, pid).length
      )
        return;
      const panes = stdout.trim().split("\n");
      if (
        panes.some(
          (value) =>
            !/^\d+$/.test(value) || Number(value) <= 1 || Number(value) === pid,
        )
      )
        return;
      if (
        !(await sameIdentity()) ||
        performance.now() - observedAt > 1000 ||
        !current()
      )
        return;
      reservation.committing = true;
      orphanReaperIo.signal(pid);
      log(
        `[ORPHAN] reaped verified childless pid=${pid} for ${shortId(sessionId)} (stranded off ${pane})`,
      );
    })
    .catch((err) => {
      log(
        `[ORPHAN] refused pid=${pid} for ${shortId(sessionId)}: ${String(err)}`,
      );
    });
  try {
    await Promise.race([work, revoked]);
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener("abort", reservation.cancel);
    reservation.cancel();
    if (hibernationInFlight.get(sessionId) === reservation)
      hibernationInFlight.delete(sessionId);
    for (const target of targets)
      if (tmuxTargetLocks.get(target) === reservation.done)
        tmuxTargetLocks.delete(target);
    release();
  }
}

export const paneVerdictsForTests = { paneRouteVerdict, panePresenceVerdict };

export const orphanReaperForTests = {
  reapOrphanedAgent,
  io: orphanReaperIo,
  pendingAgentSwitches,
  get restartingSessionIds() {
    return restartingSessionIds;
  },
  processedCommandIds,
  withTmuxLock,
};

export async function acceptTrustPrompt(target: string): Promise<boolean> {
  // Grok paints y/n with no cursor glyph, so the highlight walker below would
  // return "none" and press nothing forever. The TUI itself names `y` as the
  // grant key — send that, never Enter (there is no highlighted row).
  try {
    const { stdout } = await tmuxExec([
      "capture-pane",
      "-p",
      "-J",
      "-t",
      target,
      "-S",
      `-${GROK_TRUST_PANE_CAPTURE_LINES}`,
    ]);
    const grantKey = isGrokTrustDialog(stdout)
      ? "y"
      : isCursorTrustDialog(stdout)
        ? "a"
        : null;
    if (grantKey) {
      log(`Answering folder-trust dialog in ${target} (${grantKey})`);
      await tmuxExec(["send-keys", "-t", target, grantKey]);
      await new Promise((r) => setTimeout(r, 1500));
      return true;
    }
  } catch {}
  const accepted = await selectHighlightedOption(
    target,
    isTrustAffirmativeRow,
    "the folder-trust dialog",
  );
  // The agent boots behind this dialog; give it a moment before the caller re-reads.
  if (accepted) await new Promise((r) => setTimeout(r, 1500));
  return accepted;
}

// Read the list, move the highlight onto the target row, re-read to prove it
// moved, and only then press Enter. If the highlight cannot be placed, press
// NOTHING. Never confirming is recoverable; confirming the wrong option is not.
export async function selectHighlightedOption(
  target: string,
  isTarget: (line: string) => boolean,
  dialog: string,
): Promise<boolean> {
  const capture = async (): Promise<string[]> => {
    const { stdout } = await tmuxExec([
      "capture-pane",
      "-p",
      "-J",
      "-t",
      target,
      "-S",
      "-30",
    ]);
    return stdout.split("\n");
  };
  const press = async (key: string, times = 1) => {
    for (let i = 0; i < times; i++) {
      await tmuxExec(["send-keys", "-t", target, key]);
      await new Promise((r) => setTimeout(r, 120));
    }
  };

  for (let attempt = 0; attempt < 4; attempt++) {
    const step = planHighlightStep(await capture(), isTarget);
    if (step.action === "none") {
      log(`Not touching ${dialog} in ${target}: ${step.reason}`);
      return false;
    }
    if (step.action === "confirm") {
      log(`Selecting "${step.option}" in ${dialog} in ${target} (Enter)`);
      await tmuxExec(["send-keys", "-t", target, "Enter"]);
      await new Promise((r) => setTimeout(r, 500));
      return true;
    }
    await press(step.key, step.times);
    await new Promise((r) => setTimeout(r, 300));
    // Loop re-reads and only confirms once the highlight is provably on the target.
  }
  log(
    `Could not place the highlight on the target option of ${dialog} in ${target}; pressing nothing`,
  );
  return false;
}

// One read of a pane's live state, no keys sent. ensureTmuxReady loops on
// this and presses corrective keys; the escape handler reads it once to learn
// whether there is a turn to interrupt.
export async function captureTmuxLiveState(
  target: string,
  glyphlessPattern: RegExp | null,
  captureLines: number,
): Promise<{ stdout: string; region: string; state: TmuxLiveState }> {
  const { stdout } = await tmuxExec([
    "capture-pane",
    "-p",
    "-J",
    "-t",
    target,
    "-S",
    `-${captureLines}`,
  ]);
  const region = glyphlessPattern ? stdout : extractTmuxLiveRegion(stdout);
  const state = glyphlessPattern
    ? classifyGlyphlessClientPaneState(stdout, glyphlessPattern)
    : classifyTmuxLiveState(region);
  return { stdout, region, state };
}
// Sessions this daemon parked to stay under the fleet cap. They keep beating
// (see runHibernationPass) but hold no pane, so the entry is what tells a live
// session apart from a parked one without a Convex read.
const hibernatedSessions = new Set<string>();
// Session ids whose park stamp this daemon has cleared since it booted. The set
// above is emptied by a restart, so after one the daemon cannot tell a session
// it parked from one it never touched, and a wake that trusts only the set
// leaves hibernated_at on a session that visibly has a pane. The first wake of
// any session therefore clears the stamp whether or not the daemon remembers
// parking it, and this set keeps that to one extra write per session per boot
// instead of one per message delivery.
const hibernationStampCleared = new Map<string, string>();
// A teardown retires the session, so there is no wake coming to clear the mark
// and nothing left on the server to clear it from. Local bookkeeping only: no
// status write, no log line. Without this a killed parked session stayed in the
// set for the life of the daemon and the live-versus-parked count over-reported.
function forgetHibernationPark(sessionId: string | undefined): void {
  if (!sessionId) return;
  expectedHibernationExits.delete(sessionId);
  hibernatedSessions.delete(sessionId);
  hibernationStampCleared.delete(sessionId);
  pendingHibernationStamps.delete(sessionId);
  const parking = hibernationInFlight.get(sessionId);
  if (parking) parking.cancel();
}
let heartbeatMaintenanceCount = 0;
const HEALTH_CHECK_EVERY_N_HEARTBEATS = 3;

// Tmux-kill policy: the daemon only tears down a managed tmux session in
// response to an *unambiguous* death signal — the session is no longer listed
// by tmux at all (a `tmux has-session` failure). Passive indicators ("no agent
// process visible in the pane's process tree", "JSONL hasn't been written for
// N minutes", "CPU is near zero") are never enough to justify auto-killing
// a worker. Operators drive repair via the UI's Kill & restart action when
// they see a session looks wedged.

// Heartbeat responses are intentionally ignored. The old "dismissed + idle for
// 1h → kill" auto-reap was removed: dismissal is a UI state, not a worker
// lifecycle signal — a user can dismiss a card and still expect the agent
// running when they return. Workers live until the user explicitly kills them.
// (The batched heartbeat therefore returns only a count, not per-session state.)

// Codex tmux pane monitoring for permission prompts
const codexPermissionPollers = new Map<string, NodeJS.Timeout>();
const codexPermissionRunning = new Set<string>(); // sessionIds with an in-flight tmux capture

let codexAppServerInstance: CodexAppServer | null = null;
let codexApprovalHookShutdown: (() => void) | undefined;
type AppServerTurnProgress = {
  threadId: string;
  model?: string;
  items: ThreadItem[];
  lastSyncedSignature?: string;
  syncChain?: Promise<void>;
};
// Claude conversations that run through the Agent SDK in a host process instead
// of a tmux pane (claudeSdk/backend.ts). Set up in the daemon's main.
let claudeSdkBackend: ClaudeSdkBackend | null = null;
const appServerTurnProgress = new Map<string, AppServerTurnProgress>();
const APP_SERVER_THREAD_TTL_MS = 7 * 24 * 60 * 60 * 1000;
let codexRecoveryQueue: CodexRecoveryQueue | null = null;
const appServerRecoveryRetryAt = new Map<string, number>();
const appServerRecoveringThreads = new Set<string>();
let appServerShuttingDown = false;
let codexOwnedPilot: ReturnType<typeof createCodexOwnedPilot>;

/** New threads and turns must use the login currently on disk. Codex keeps
 * the account identity it started with in memory, so a browser login for a
 * different account requires an orderly app-server restart. Wait for recovery
 * before sending to an existing thread in the replacement process. */
async function readyCodexAppServer(
  conversationId?: string,
): Promise<CodexAppServer | null> {
  const server = codexAppServerInstance;
  if (!server || appServerShuttingDown) return null;
  await server.restartIfAuthChanged();
  // Fresh threads can start while unrelated saved conversations recover. A
  // message for an existing saved thread needs its binding before turn/start.
  if (
    conversationId &&
    persistedAppServerThreads.has(conversationId) &&
    !appServerConversations.has(conversationId)
  ) {
    appServerRecoveryRetryAt.delete(conversationId);
    await codexRecoveryQueue?.demand(conversationId);
  }
  return server.running && !appServerShuttingDown ? server : null;
}

export function isSupersededAppServerSession(
  sessionId: string,
  conversationId = conversationCacheRef?.[sessionId],
  live: ReadonlyMap<string, string> = appServerConversations,
  persisted: ReadonlyMap<
    string,
    PersistedAppServerThreadRecord
  > = persistedAppServerThreads,
  cache: Record<string, string> | null | undefined = conversationCacheRef,
  reverse?: Readonly<Record<string, string>>,
): boolean {
  if (!conversationId) return false;
  const threadId =
    live.get(conversationId) ?? persisted.get(conversationId)?.threadId;
  if (threadId) return threadId !== sessionId;
  // After a switch away from Codex the live/persisted maps are empty, but the
  // conversation cache still aliases the old thread. A different live binding
  // means this id is leftover — its output must not land on the new agent.
  if (!cache) return false;
  const liveId = reverse
    ? reverse[conversationId]
    : findCachedSessionIdForConversation(cache, conversationId);
  return !!liveId && liveId !== sessionId;
}

// The superseded check for a fleet pass: `reverse` is the conversation cache
// inverted once for the whole pass. Without it every call scans the cache
// (41k entries on a busy machine) for the one conversation, twice per
// due session per tick, which pinned the loop through a 50s freeze under load
// (2026-10-14).
function isSupersededInPass(
  sessionId: string,
  reverse?: Readonly<Record<string, string>>,
): boolean {
  const cache = conversationCacheRef;
  return isSupersededAppServerSession(
    sessionId,
    cache?.[sessionId],
    appServerConversations,
    persistedAppServerThreads,
    cache,
    reverse,
  );
}

export function currentHeartbeatSessions(
  sessions: Iterable<string> = managedHeartbeatSessions,
  cache: ConversationCache | null = conversationCacheRef,
  live: ReadonlyMap<string, string> = appServerConversations,
  persisted: ReadonlyMap<
    string,
    PersistedAppServerThreadRecord
  > = persistedAppServerThreads,
  reverse: Readonly<Record<string, string>> = cache
    ? buildReverseConversationCache(cache)
    : {},
  ownedPilot:
    | Pick<NonNullable<typeof codexOwnedPilot>, "ownsThread">
    | undefined = codexOwnedPilot,
): string[] {
  return [...sessions].filter(
    (id) =>
      !ownedPilot?.ownsThread(id) &&
      !isSupersededAppServerSession(
        id,
        cache?.[id],
        live,
        persisted,
        cache,
        reverse,
      ),
  );
}

export function codexForkParentIdFromHead(
  headContent: string,
): string | undefined {
  const firstLine = headContent
    .split("\n")
    .find((line) => line.trim().length > 0);
  if (!firstLine) return undefined;
  try {
    const parsed = JSON.parse(firstLine) as {
      type?: string;
      payload?: { forked_from_id?: string };
    };
    return parsed.type === "session_meta" &&
      typeof parsed.payload?.forked_from_id === "string"
      ? parsed.payload.forked_from_id
      : undefined;
  } catch {
    return undefined;
  }
}

export function isAppServerOwnedCodexTranscript(
  sessionId: string,
  headContent: string,
  liveThreadIds: ReadonlySet<string>,
  persistedThreadIds: ReadonlySet<string>,
  pendingForkParents: ReadonlySet<string>,
): boolean {
  if (isAppServerManagedCodexSessionHead(headContent)) return true;
  if (liveThreadIds.has(sessionId) || persistedThreadIds.has(sessionId))
    return true;
  const forkParentId = codexForkParentIdFromHead(headContent);
  return !!forkParentId && pendingForkParents.has(forkParentId);
}

/** A rollout the app-server forked from a codecast import (a `codecast-fork-*`
 *  file written by generateCodexJsonl) starts with the whole imported history
 *  replayed under fresh item ids and fork-time timestamps. Nothing in that
 *  prefix is new: it is the conversation's own past, already in Convex. If the
 *  fork's registration never landed (thread/fork timed out, daemon restarted),
 *  ingesting the file from offset 0 re-creates every message as if typed at
 *  fork time (jx7652s and jx7b88a, 2026-09-04). So on the FIRST sight of such
 *  a rollout with no position, pin it at EOF; later appends are real turns
 *  (a tmux `codex resume` fallback writes there) and sync normally. */
export function isImportBornCodexRolloutFirstSight(
  lastPosition: number,
  forkParentFileName: string | null,
): boolean {
  return (
    lastPosition === 0 &&
    !!forkParentFileName &&
    forkParentFileName.startsWith("codecast-fork-")
  );
}

export function upsertAppServerThreadRegistration(
  threads: Map<string, AppServerThreadEntry>,
  conversations: Map<string, string>,
  conversationId: string,
  threadId: string,
  extra?: Partial<AppServerThreadEntry>,
): void {
  const existingThreadId = conversations.get(conversationId);
  if (existingThreadId && existingThreadId !== threadId) {
    const existingThreadEntry = threads.get(existingThreadId);
    if (existingThreadEntry?.conversationId === conversationId) {
      threads.delete(existingThreadId);
    }
  }

  const existingConversation = threads.get(threadId)?.conversationId;
  if (existingConversation && existingConversation !== conversationId) {
    conversations.delete(existingConversation);
  }

  threads.set(threadId, { threadId, conversationId, ...extra });
  conversations.set(conversationId, threadId);
}

export function removeAppServerThreadRegistration(
  threads: Map<string, AppServerThreadEntry>,
  conversations: Map<string, string>,
  conversationId: string,
  threadId?: string,
): void {
  const resolvedThreadId = threadId ?? conversations.get(conversationId);
  conversations.delete(conversationId);
  if (!resolvedThreadId) return;
  const existing = threads.get(resolvedThreadId);
  if (existing?.conversationId === conversationId) {
    threads.delete(resolvedThreadId);
  }
}

function findActiveTurnForThread(threadId: string): string | undefined {
  for (const [turnId, progress] of appServerTurnProgress) {
    if (progress.threadId === threadId) return turnId;
  }
  return undefined;
}

/**
 * Tear down EVERY live backend bound to a conversation, regardless of agent type.
 *
 * A conversation must own exactly one backend. A cross-agent reconfigure
 * (Codex <-> Claude, allowed pre-first-message) or a same-agent restart enqueues
 * a fresh start_session. The Codex start registers an app-server thread and
 * returns BEFORE the tmux kill-before-create block, so without this a later
 * Claude start would leave the Codex thread alive alongside the new tmux (and
 * vice-versa) -- a split-brain where two agents answer one conversation, the
 * first user turn is stranded on the loser, and an orphan welcome-screen pane is
 * left behind (ct-33497).
 *
 * Dependencies are injected so this is unit-testable without a real tmux /
 * app-server. Server-side status is intentionally left to callers: kill_session
 * marks the session completed; start_session is about to re-register and claim.
 */
export async function teardownConversationBackends(
  conversationId: string,
  deps: {
    appServerConversations: Map<string, string>;
    appServerThreads: Map<string, AppServerThreadEntry>;
    startedTmux: {
      get(conversationId: string): { tmuxSession: string } | undefined;
    };
    killTmuxTree: (tmuxSession: string) => Promise<void>;
    deleteStarted: (conversationId: string) => void;
    stopHeartbeat: (sessionId: string) => void;
    forgetPersisted: (conversationId: string) => void;
    isValidTmuxTarget?: (target: string) => boolean;
    interruptActiveTurn?: (threadId: string) => Promise<void>;
    onLog?: (message: string) => void;
    // Escape already falls back here. Teardown used to miss it, so a Codex
    // thread that survived a daemon restart (or a dropped live map) kept
    // answering after an in-place agent switch (ct-51691).
    persistedThreadId?: string;
  },
): Promise<{
  killedAppServer: boolean;
  killedTmux: boolean;
  appServerThreadId?: string;
}> {
  let killedAppServer = false;
  let killedTmux = false;

  // 1. App-server agent (Codex) thread.
  const appServerThreadId =
    deps.appServerConversations.get(conversationId) ?? deps.persistedThreadId;
  if (appServerThreadId) {
    if (deps.interruptActiveTurn) {
      try {
        await deps.interruptActiveTurn(appServerThreadId);
      } catch {}
    }
    removeAppServerThreadRegistration(
      deps.appServerThreads,
      deps.appServerConversations,
      conversationId,
      appServerThreadId,
    );
    deps.forgetPersisted(conversationId);
    deps.stopHeartbeat(appServerThreadId);
    killedAppServer = true;
    deps.onLog?.(
      `[REMOTE] Tore down app-server thread ${appServerThreadId.slice(0, 8)} for conversation ${conversationId.slice(0, 12)}`,
    );
  }

  // 2. tmux-backed agent (Claude/Cursor/Gemini). The registry holds whatever
  //    agent was last started, so this kills a different-typed tmux too.
  const started = deps.startedTmux.get(conversationId);
  if (
    started &&
    (deps.isValidTmuxTarget
      ? deps.isValidTmuxTarget(started.tmuxSession)
      : true)
  ) {
    await deps.killTmuxTree(started.tmuxSession);
    deps.deleteStarted(conversationId);
    killedTmux = true;
    deps.onLog?.(
      `[REMOTE] Tore down started tmux ${started.tmuxSession} (+process tree) for conversation ${conversationId.slice(0, 12)}`,
    );
  }

  return { killedAppServer, killedTmux, appServerThreadId };
}

/** Bind {@link teardownConversationBackends} to the daemon's live globals. */
async function teardownConversationBackendsLive(
  conversationId: string,
  opts: {
    interruptActiveTurn?: boolean;
    keepSdkBinding?: boolean;
    keepCodexResume?: boolean;
    keepTurnClaims?: boolean;
  } = {},
): Promise<{
  killedAppServer: boolean;
  killedTmux: boolean;
  killedSdk?: string;
  appServerThreadId?: string;
}> {
  // Every caller stops the conversation on purpose (a kill, an agent switch, a
  // restart, a move): no turn of it is codecast's to continue. Released before
  // anything stops, so a host reported gone cannot race a resume. The one
  // exception restarts a pane to carry a recovery continue (keepTurnClaims):
  // that continue IS the claim's resume, and its attempt must keep counting.
  if (!opts.keepTurnClaims) turnClaims().releaseConversation(conversationId);
  // A cloud agent has no pane to kill; stopping it cancels its running turn.
  if (opts.interruptActiveTurn)
    cloudAgents.interruptInBackground(conversationId);
  // A Claude SDK host is stopped, and its binding dropped: whatever runs the
  // conversation next (a new start, another agent) is not this host. A kill
  // keeps it (keepSdkBinding), so a Restart or an account recycle resumes on the
  // SDK backend; the resume gate keeps a killed conversation down.
  const sdkSession = claudeSdkBackend?.sessionFor(conversationId);
  if (sdkSession) {
    await claudeSdkBackend!
      .stop(conversationId, { forget: !opts.keepSdkBinding })
      .catch((err) =>
        log(
          `[claude-sdk] stop failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
    stopManagedSessionHeartbeat(sdkSession);
    log(
      `[REMOTE] Tore down Claude SDK host ${sdkSession.slice(0, 8)} for conversation ${conversationId.slice(0, 12)}`,
    );
  }
  const persisted = persistedAppServerThreads.get(conversationId);
  const torn = await teardownConversationBackends(conversationId, {
    appServerConversations,
    appServerThreads,
    startedTmux: startedSessionTmux,
    killTmuxTree: killTmuxSessionAndTree,
    deleteStarted: deleteStartedSession,
    stopHeartbeat: stopManagedSessionHeartbeat,
    // A kill keeps a Codex thread's saved record, as it keeps the SDK binding:
    // that record is the only way the thread comes back. A message queued after
    // the kill revives the conversation on the server, and delivery resumes the
    // thread from this record; without it the message retried every 5 minutes
    // forever (four ads-portfolio threads, 228 retries, 2026-11-11). Settled, so
    // the recovery sweep never continues the interrupted turn on its own.
    forgetPersisted: opts.keepCodexResume
      ? settlePersistedAppServerConversation
      : forgetPersistedAppServerConversation,
    isValidTmuxTarget: validateTmuxTarget,
    persistedThreadId: persisted?.threadId,
    interruptActiveTurn: opts.interruptActiveTurn
      ? async (threadId: string) => {
          if (!codexAppServerInstance?.running) return;
          const activeTurnId =
            findActiveTurnForThread(threadId) ?? persisted?.activeTurnId;
          if (activeTurnId)
            await codexAppServerInstance.turnInterrupt(threadId, activeTurnId);
        }
      : undefined,
    onLog: log,
  });
  // Once more after the stop: a hook from the dying process (a tool call
  // posted in the same second) could have reopened it.
  if (!opts.keepTurnClaims) turnClaims().releaseConversation(conversationId);
  return sdkSession ? { ...torn, killedSdk: sdkSession } : torn;
}

/**
 * Stop EVERY local backend for a session so nothing keeps running on this
 * machine: the started tmux + app-server thread (teardownConversationBackendsLive),
 * the live process tree, the auto-resume tmux (resumeSessionCache), any zombie
 * cc-resume tmux still matching the session id, and the per-session heartbeat +
 * caches. Best-effort and idempotent. Shared by kill_session and move_to_device:
 * an auto-resumed copy lives in resumeSessionCache (a `cc-resume-*` tmux), which
 * teardownConversationBackendsLive alone does NOT reap — leaving it alive after a
 * move is exactly the split-brain where the local machine keeps answering.
 */
// What a session started outside its agent's tree (tmux panes it created,
// jobs it backgrounded) and is still running. The agent's own tree stops with
// the agent; these do not, so a move stops them explicitly.
async function sessionProcessesOutsideTree(
  sessionId: string,
): Promise<ResourceProcess[]> {
  const snapshot = await captureProcessSnapshot();
  const live = new Map<string, number>();
  for (const [id, info] of sessionProcessCache) live.set(id, info.pid);
  return processesStartedOutside(snapshot, live, sessionId);
}

// The tmux sessions the agent created: tmux copied its id into their
// environment (ensureTmuxCarriesSessionIds). A pane's shell is often a system
// binary whose environment cannot be read, so the session itself is closed.
async function tmuxSessionsCreatedBy(sessionId: string): Promise<string[]> {
  let names: string[];
  try {
    names = (
      await tmuxExec(["list-sessions", "-F", "#{session_name}"], {
        timeout: 3000,
      })
    ).stdout
      .split("\n")
      .filter(Boolean);
  } catch {
    return [];
  }
  const out: string[] = [];
  let hosts: Set<number> | undefined;
  for (const name of names) {
    // A session codecast made is some session's home, never what an agent opened.
    if (isCodecastCreatedTmuxName(name)) continue;
    try {
      if (
        !tmuxEnvNamesSession(
          (await tmuxExec(["show-environment", "-t", name], { timeout: 3000 }))
            .stdout,
          sessionId,
        )
      )
        continue;
      // Another live agent running in one of its panes keeps the session open.
      hosts ??= await livePaneHosts(sessionId);
      const panes = (
        await tmuxExec(["list-panes", "-s", "-t", name, "-F", "#{pane_pid}"], {
          timeout: 3000,
        })
      ).stdout
        .split("\n")
        .map(Number)
        .filter(Boolean);
      if (panes.some((pid) => hosts!.has(pid))) {
        log(
          `[MIGRATE] left tmux session ${name} open: another live session runs in it`,
        );
        continue;
      }
      out.push(name);
    } catch {
      /* gone meanwhile */
    }
  }
  return out;
}

// Every ancestor of every other live agent: a pane whose pid is among them hosts that agent.
async function livePaneHosts(exceptSessionId: string): Promise<Set<number>> {
  const snapshot = await captureProcessSnapshot().catch(
    () => new Map<number, { ppid: number }>(),
  );
  const out = new Set<number>();
  for (const [id, info] of sessionProcessCache) {
    if (id === exceptSessionId) continue;
    for (
      let pid: number | undefined = info.pid, n = 0;
      pid && pid > 1 && n < 64;
      pid = snapshot.get(pid)?.ppid, n++
    )
      out.add(pid);
  }
  return out;
}

// Stop them. Rows come from one table read and every pid must still run the
// program the attribution named, so a recycled pid is never signalled.
async function stopSessionProcessesOutsideTree(
  sessionId: string,
): Promise<ResourceProcess[]> {
  const procs = await sessionProcessesOutsideTree(sessionId).catch(
    () => [] as ResourceProcess[],
  );
  const tmuxSessions = await tmuxSessionsCreatedBy(sessionId);
  for (const name of tmuxSessions)
    await tmuxExec(["kill-session", "-t", name], { timeout: 3000 }).catch(
      () => {},
    );
  if (tmuxSessions.length)
    log(
      `[MIGRATE] closed tmux session(s) ${shortId(sessionId)} created: ${tmuxSessions.join(", ")}`,
    );
  if (procs.length === 0) return [];
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const rows = (await snapshotProcessTableAsync({ timeout: 10_000 })).filter(
    (r) => {
      const p = byPid.get(r.pid);
      return p && r.command.includes(p.name.slice(0, 15));
    },
  );
  const depth = (r: ProcRow) => {
    let d = 0;
    for (let c = byPid.get(r.ppid); c && d < 64; c = byPid.get(c.ppid)) d++;
    return d;
  };
  rows.sort((a, b) => depth(b) - depth(a));
  const { terminated, killed } = await killProcessTree(rows);
  log(
    `[MIGRATE] stopped ${terminated + killed} of ${procs.length} process(es) ${shortId(sessionId)} started outside its tree: ${procs
      .slice(0, 6)
      .map((p) => `${p.name} (${p.pid}, ${p.detached})`)
      .join(", ")}${procs.length > 6 ? ", ..." : ""}`,
  );
  return procs.filter((p) => rows.some((r) => r.pid === p.pid));
}

async function stopLocalSessionBackends(
  conversationId: string,
  sessionId: string | undefined,
): Promise<void> {
  await (
    await ensureSessionProcess()
  ).stopLocalSessionBackends(conversationId, sessionId);
}

function makeAppServerTurnProgress(
  threadId: string,
  model?: string,
): AppServerTurnProgress {
  return {
    threadId,
    model,
    items: [],
  };
}

function clearAppServerTurnProgress(turnId: string): void {
  appServerTurnProgress.delete(turnId);
}

function clearLiveAppServerThreadRegistrations(): void {
  appServerThreads.clear();
  appServerConversations.clear();
  for (const turnId of appServerTurnProgress.keys()) {
    clearAppServerTurnProgress(turnId);
  }
}

function buildAppServerProgressSignature(messages: RawMessage[]): string {
  return JSON.stringify(
    messages.map((message) => ({
      uuid: message.uuid,
      role: message.role,
      content: message.content,
      thinking: message.thinking,
      toolCalls: message.toolCalls,
      toolResults: message.toolResults,
      images: message.images,
      files: message.files,
      subtype: message.subtype,
      model: message.model,
    })),
  );
}

async function syncAppServerTurnMessagesIfChanged(
  turnId: string,
  conversationId: string,
  messages: RawMessage[],
  syncService: SyncService,
  retryQueue: RetryQueue,
  threadIdForLog: string,
): Promise<void> {
  if (messages.length === 0) return;
  const progress = appServerTurnProgress.get(turnId);
  if (!progress) return;
  const previous = progress.syncChain ?? Promise.resolve();
  messages = messages.map((message) =>
    message.role === "assistant" && !message.model
      ? { ...message, model: progress.model }
      : message,
  );
  const run = previous
    .catch(() => {})
    .then(async () => {
      const current = appServerTurnProgress.get(turnId);
      if (!current) return;
      const signature = buildAppServerProgressSignature(messages);
      if (current.lastSyncedSignature === signature) return;
      await syncLiveMessages(
        messages,
        conversationId,
        syncService,
        retryQueue,
        turnId,
        () => {
          current.lastSyncedSignature = signature;
          syncStats.messagesSynced += messages.length;
          syncStats.sessionsActive.add(threadIdForLog);
        },
      );
    });
  const marker = run.then(
    () => undefined,
    () => undefined,
  );
  progress.syncChain = marker;
  try {
    await run;
  } finally {
    if (progress.syncChain === marker) {
      progress.syncChain = undefined;
    }
  }
}

/** Returns false when the record could not be written, so a caller that needs
 *  the write to be durable (policy invalidation) can refuse to proceed. */
function persistAppServerThreadRegistrations(): boolean {
  try {
    const data: Record<string, PersistedAppServerThreadRecord> = {};
    const now = Date.now();
    for (const [conversationId, record] of persistedAppServerThreads) {
      if (now - record.updatedAt < APP_SERVER_THREAD_TTL_MS) {
        data[conversationId] = record;
      }
    }
    const temp = `${APP_SERVER_THREADS_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(data), "utf-8");
    fs.renameSync(temp, APP_SERVER_THREADS_FILE);
    return true;
  } catch (err) {
    logError(
      "[codex-app-server] could not persist thread registrations",
      err instanceof Error ? err : new Error(String(err)),
    );
    return false;
  }
}

/**
 * The policy the live client recorded for a thread, falling back to whatever the
 * record already held. Read at persist time rather than threaded through every
 * registration call site, because the client learns it from the server's own
 * start, resume and fork responses.
 */
function policyForPersist(
  threadId: string,
  previous?: PersistedCodexThread,
): SandboxPolicy | null | undefined {
  return persistedPolicyFor({
    pending: !!codexAppServerInstance?.hasPendingPolicyChange(threadId),
    invalidated: !!codexAppServerInstance?.isPolicyInvalidated(threadId),
    live: codexAppServerInstance?.policyForThread(threadId),
    previous: previous?.sandboxPolicy,
  });
}

function registerAppServerConversation(
  conversationId: string,
  threadId: string,
  opts: Partial<
    Pick<
      PersistedCodexThread,
      "cwd" | "updatedAt" | "approvalPolicy" | "sandbox"
    >
  > & { persist?: boolean } = {},
): void {
  const updatedAt = opts.updatedAt ?? Date.now();
  const existingConversation = appServerThreads.get(threadId)?.conversationId;
  upsertAppServerThreadRegistration(
    appServerThreads,
    appServerConversations,
    conversationId,
    threadId,
    {
      cwd: opts.cwd,
      approvalPolicy: opts.approvalPolicy,
      sandbox: opts.sandbox,
    },
  );
  if (!opts.persist) return;
  if (existingConversation && existingConversation !== conversationId) {
    persistedAppServerThreads.delete(existingConversation);
  }
  const previous = persistedAppServerThreads.get(conversationId);
  const carried = previous?.threadId === threadId ? previous : undefined;
  persistedAppServerThreads.set(
    conversationId,
    buildPersistedCodexThread({
      carried,
      threadId,
      updatedAt,
      cwd: opts.cwd,
      approvalPolicy: opts.approvalPolicy,
      sandbox: opts.sandbox,
      sandboxPolicy: policyForPersist(threadId, carried),
    }),
  );
  persistAppServerThreadRegistrations();
}

/** Keeps a stopped thread resumable on demand: its record stays, its turn is no longer in flight. */
function settlePersistedAppServerConversation(conversationId: string): void {
  const record = persistedAppServerThreads.get(conversationId);
  if (!record) return;
  appServerRecoveryRetryAt.delete(conversationId);
  if (record.activeTurnId)
    persistedAppServerThreads.set(
      conversationId,
      settledCodexRecord(record, record.activeTurnId),
    );
  persistAppServerThreadRegistrations();
}

function forgetPersistedAppServerConversation(conversationId: string): void {
  if (!persistedAppServerThreads.delete(conversationId)) return;
  appServerRecoveryRetryAt.delete(conversationId);
  persistAppServerThreadRegistrations();
}

/**
 * Persists a policy change and NOTHING else. Deliberately not
 * markAppServerConversationResumable, which writes a fresh lifecycle record: the
 * rehydrate loop detects a replaced conversation by object identity, so a policy
 * refresh has to leave the record it updates in place.
 */
function persistThreadPolicyOnly(
  conversationId: string,
  threadId: string,
): boolean {
  const record = persistedAppServerThreads.get(conversationId);
  if (!applyPolicyInPlace(record, threadId, policyForPersist(threadId, record)))
    return true;
  return persistAppServerThreadRegistrations();
}

function markAppServerConversationResumable(
  conversationId: string,
  threadId?: string,
  updatedAt: number = Date.now(),
): boolean {
  const resolvedThreadId =
    threadId ?? appServerConversations.get(conversationId);
  if (!resolvedThreadId) return false;
  const liveEntry = appServerThreads.get(resolvedThreadId);
  const previous = persistedAppServerThreads.get(conversationId);
  // A thread the live map has forgotten still has a saved cwd, policy and
  // sandbox worth keeping: erasing them here is what left records that later
  // resumed under whatever default Codex chose.
  const carried =
    previous?.threadId === resolvedThreadId ? previous : undefined;
  persistedAppServerThreads.set(
    conversationId,
    buildPersistedCodexThread({
      carried,
      threadId: resolvedThreadId,
      updatedAt,
      cwd: liveEntry?.cwd,
      approvalPolicy: liveEntry?.approvalPolicy,
      sandbox: liveEntry?.sandbox,
      sandboxPolicy: policyForPersist(resolvedThreadId, carried),
    }),
  );
  return persistAppServerThreadRegistrations();
}

async function rehydratePersistedAppServerThreads(
  requestedConversations: ReadonlySet<string> = new Set(),
): Promise<void> {
  const server = codexAppServerInstance;
  if (
    !server?.running ||
    appServerShuttingDown ||
    persistedAppServerThreads.size === 0
  )
    return;

  const entries = [...persistedAppServerThreads.entries()];
  let resumed = 0;
  let dropped = 0;

  for (const [conversationId, record] of entries) {
    if (!server.running || appServerShuttingDown) break;
    if (!record.activeTurnId && !requestedConversations.has(conversationId))
      continue;
    if (persistedAppServerThreads.get(conversationId) !== record) continue;
    if (pendingAgentSwitches.has(conversationId)) continue;
    if ((appServerRecoveryRetryAt.get(conversationId) ?? 0) > Date.now())
      continue;
    const service = syncServiceRef;
    if (service) {
      const switched = await service.getConversationLifecycle(conversationId);
      if (
        switched?.hideStateKnown &&
        switched.agentType &&
        !conversationUsesCodexAppServer(switched.agentType)
      ) {
        dropped++;
        const staleThreadId = appServerConversations.get(conversationId);
        if (staleThreadId) {
          removeAppServerThreadRegistration(
            appServerThreads,
            appServerConversations,
            conversationId,
            staleThreadId,
          );
        }
        forgetPersistedAppServerConversation(conversationId);
        log(
          `[codex-app-server] dropping persisted thread for ${conversationId.slice(0, 12)} — conversation is ${switched.agentType}, not Codex after switch`,
        );
        continue;
      }
    } else {
      // Don't revive a Codex thread until we can read the conversation's agent.
      continue;
    }
    if (
      appServerConversations.has(conversationId) &&
      (!record.activeTurnId || findActiveTurnForThread(record.threadId))
    )
      continue;
    try {
      let hasPendingMessages = false;
      if (record.activeTurnId) {
        if (!service) continue;
        const [lifecycle, owner] = await Promise.all([
          service.getConversationLifecycle(conversationId),
          service.getConversationOwnerInfo(conversationId),
        ]);
        if (!lifecycle?.hideStateKnown || !owner)
          throw new Error(
            "Codex recovery is waiting to verify the conversation owner and lifecycle",
          );
        if (
          lifecycle.inboxKilledAt ||
          lifecycle.closed ||
          lifecycle.status === "completed" ||
          owner.ownerDeviceId !== deviceId()
        ) {
          forgetPersistedAppServerConversation(conversationId);
          continue;
        }
        hasPendingMessages = !!lifecycle.hasPendingMessages;
        if (hasPendingMessages && appServerConversations.has(conversationId))
          continue;
      }
      const { thread, model, sandbox } = await server.threadResume(
        codexResumeParams(record),
      );
      if (
        appServerShuttingDown ||
        !server.running ||
        persistedAppServerThreads.get(conversationId) !== record ||
        pendingAgentSwitches.has(conversationId)
      )
        continue;
      registerAppServerConversation(conversationId, record.threadId, {
        cwd: record.cwd,
        updatedAt: record.updatedAt,
        persist: false,
        ...codexApprovalSettings,
      });
      log(
        `[codex-app-server] resumed thread ${record.threadId.slice(0, 8)} policy=${sandbox?.type ?? "server-default"}`,
      );
      // The server row that names this thread may be gone (reaped while the
      // daemon was down). Heartbeats only refresh a row that exists, and the
      // thread id is how the server tells which conversation a status write,
      // or a line its agent posts, belongs to: register it as the start path does.
      syncServiceRef
        ?.registerManagedSession(
          record.threadId,
          process.pid,
          undefined,
          conversationId,
        )
        .catch(logConvexFailure);
      ensureManagedSessionHeartbeat(record.threadId);
      resumed++;
      const active = thread.turns
        ?.filter((t) => t.status === "inProgress")
        .at(-1);
      if (active && !appServerTurnProgress.has(active.id)) {
        const progress = makeAppServerTurnProgress(record.threadId, model);
        progress.items = active.items?.slice() ?? [];
        appServerTurnProgress.set(active.id, progress);
      }
      if (hasPendingMessages) continue;
      appServerRecoveringThreads.add(record.threadId);
      try {
        const action = await recoverCodexTurn({
          record,
          thread,
          save: (next) => {
            persistedAppServerThreads.set(conversationId, next);
            persistAppServerThreadRegistrations();
          },
          start: (input) => server.turnStart(input),
        });
        if (action === "exhausted")
          throw new Error(
            `Codex could not continue after ${MAX_CODEX_RECOVERY_ATTEMPTS} recovery attempts. The saved conversation is intact; send a message to retry.`,
          );
        if (action === "continue") {
          log(
            `[codex-app-server] recovered interrupted turn ${record.activeTurnId?.slice(0, 8)} for conv=${conversationId.slice(0, 12)}`,
          );
          syncServiceRef
            ?.setSessionError(conversationId, undefined, { force: true })
            .catch(logConvexFailure);
        }
        appServerRecoveryRetryAt.delete(conversationId);
      } finally {
        appServerRecoveringThreads.delete(record.threadId);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (isMissingAppServerThreadError(err)) {
        dropped++;
        forgetPersistedAppServerConversation(conversationId);
      } else {
        appServerRecoveryRetryAt.set(conversationId, Date.now() + 30_000);
      }
      logError(
        `[codex-app-server] recovery failed for conv=${conversationId.slice(0, 12)}`,
        err instanceof Error ? err : new Error(message),
      );
      if (record.activeTurnId && syncServiceRef) {
        sendAgentStatus(
          syncServiceRef,
          conversationId,
          record.threadId,
          "stopped",
        );
        syncServiceRef
          .setSessionError(conversationId, message, { force: true })
          .catch(logConvexFailure);
      }
    }
  }

  if (dropped > 0) {
    persistAppServerThreadRegistrations();
  }
  if (resumed > 0 || dropped > 0) {
    log(
      `[codex-app-server] rehydrated ${resumed} persisted thread(s), dropped ${dropped}`,
    );
  }
}

function loadPersistedAppServerThreadRegistrations(): void {
  try {
    if (!fs.existsSync(APP_SERVER_THREADS_FILE)) return;
    const raw = JSON.parse(
      fs.readFileSync(APP_SERVER_THREADS_FILE, "utf-8"),
    ) as Record<string, PersistedAppServerThreadRecord>;
    const now = Date.now();
    let loaded = 0;
    for (const [conversationId, record] of Object.entries(raw)) {
      if (!record?.threadId) continue;
      const updatedAt = record.updatedAt ?? now;
      if (now - updatedAt >= APP_SERVER_THREAD_TTL_MS) continue;
      persistedAppServerThreads.set(
        conversationId,
        normalizePersistedCodexThread(record, updatedAt),
      );
      loaded++;
    }
    if (loaded > 0) {
      log(`Loaded ${loaded} app-server thread registration(s) from disk`);
    }
  } catch {}
}

const CODEX_PERMISSION_PATTERNS = [
  /Would you like to run the following command\?/,
  /Press enter to confirm or esc to cancel/,
  /Do you want to proceed\?/,
];

function startCodexPermissionPoller(
  sessionId: string,
  tmuxSession: string,
): void {
  if (codexPermissionPollers.has(sessionId)) return;
  let lastDeclinedPane: string | undefined;
  const interval = setInterval(async () => {
    if (codexPermissionRunning.has(sessionId) || isInWakeGrace()) return;
    codexPermissionRunning.add(sessionId);
    try {
      const { stdout: paneContent } = await tmuxExec(
        ["capture-pane", "-p", "-J", "-t", tmuxSession],
        { timeout: 3000, killSignal: "SIGKILL" },
      );
      if (
        !CODEX_PERMISSION_PATTERNS.some((pattern) => pattern.test(paneContent))
      ) {
        lastDeclinedPane = undefined;
        return;
      }
      if (paneContent === lastDeclinedPane) return;
      await tmuxExec(["send-keys", "-t", tmuxSession, "Escape"]);
      lastDeclinedPane = paneContent;
      log(
        `Declined unclassified Codex pane permission for session ${sessionId.slice(0, 8)}`,
      );
    } catch (err) {
      log(
        `Could not check Codex pane permissions: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      codexPermissionRunning.delete(sessionId);
    }
  }, 3000);
  codexPermissionPollers.set(sessionId, interval);
}

function stopCodexPermissionPoller(sessionId: string): void {
  const interval = codexPermissionPollers.get(sessionId);
  if (interval) {
    clearInterval(interval);
    codexPermissionPollers.delete(sessionId);
  }
}

loadPersistedAppServerThreadRegistrations();
const restartingSessionIds = new Map<string, number>();
const RESTART_GUARD_TTL_MS = 60_000;

// Prevent concurrent resume attempts on the same session
// Gap between the continues a mass revive enqueues (switch_account). Each
// resume's first request is the session's whole context, so this is the rate
// at which large requests hit the provider — the same act the server's paced
// continue performs, and so the same shared pacing (RESUME_BURST_SPACING_MS).
// Six seconds was not enough: eight sessions six seconds apart is ten
// full-context requests a minute, which still tripped the per-minute cap and
// re-parked the fleet the switch had just revived (2026-09-17).
const SWITCH_CONTINUE_SPACING_MS = RESUME_BURST_SPACING_MS;
let resumeInnerForTests: typeof autoResumeSessionInner | null = null;
let resumeTransferTouchMs = 5_000;

// ---- Tier 3: warm pool selection (pure policy, unit-tested) ----
// Only an ACTIVE recent session whose agent has DIED is a warm candidate. The
// recency window is deliberately short and mirrors the watchdog's idle-stale cutoff:
// once a session has been idle long enough to be marked completed it is no longer
// "hot", and re-warming it would resurrect work the user (or the agent) finished.
// Circuit-broken and fatally-failed sessions are excluded so we never pile resume
// attempts onto something that's already failing.
export const WARM_POOL_ACTIVE_STATUSES = new Set([
  "idle",
  "working",
  "thinking",
  "connected",
]);

export interface WarmCandidate {
  sessionId: string;
  status: string; // last hook status for the session
  tsMs: number; // when that status was observed (ms epoch)
  agentAlive: boolean; // is a live agent already attached?
  fatal: boolean;
}

export function selectSessionsToWarm(
  candidates: WarmCandidate[],
  nowMs: number,
  opts: { recencyWindowMs: number; cap: number },
): string[] {
  if (opts.cap <= 0) return [];
  return candidates
    .filter((c) => WARM_POOL_ACTIVE_STATUSES.has(c.status))
    .filter((c) => nowMs - c.tsMs <= opts.recencyWindowMs)
    .filter((c) => !c.agentAlive) // already warm — nothing to do
    .filter((c) => !c.fatal) // unrecoverable — don't try
    .sort((a, b) => b.tsMs - a.tsMs) // most-recently-active first
    .slice(0, opts.cap)
    .map((c) => c.sessionId);
}
const conversationResumeFailures = new Map<
  string,
  { count: number; lastFailure: number }
>();

function createHeartbeatFlushHost() {
  return {
    log,
    isReady: () => Boolean(syncServiceRef),
    sessions: managedHeartbeatSessions,
    currentSessions: () => currentHeartbeatSessions(),
    agentStatus: (sessionId: string) => lastSentAgentStatus.get(sessionId),
    isParked: (sessionId: string) => hibernatedSessions.has(sessionId),
    hasPane: (sessionId: string) => resumeSessionCache.has(sessionId),
    isProcessAlive: sessionRegistryProcessAlive,
    isOwnedOrSuperseded: (sessionId: string) =>
      Boolean(codexOwnedPilot?.ownsThread(sessionId)) ||
      isSupersededAppServerSession(sessionId),
    beforeFlush: () => retryHibernationStamps(),
    prepareBatchSender: () => {
      const sync = syncServiceRef;
      if (!sync) return null;
      return (payload: ReadonlyArray<HeartbeatSessionPayload>) =>
        sync.heartbeatManagedSessionsBatch([...payload]);
    },
    sendBatch: (payload: ReadonlyArray<HeartbeatSessionPayload>) =>
      syncServiceRef!.heartbeatManagedSessionsBatch([...payload]),
    onTick: runHeartbeatMaintenance,
    lastLogged: lastHeartbeatLogged,
  };
}

const heartbeatSupervisor = createEdgeMachineCoordinator({ log });

const fencedStartGate = new FencedStartGate({
  decide: (request) => heartbeatSupervisor.decideStart(request),
  liveRuns: () =>
    hostLiveRuns(
      managedHeartbeatSessions.size,
      processExecutionOwnedChildren(),
    ),
  log,
});

let daemonShutdown: ((exitCode: number) => Promise<void>) | undefined;

function exitAfterSupervisorFailure(): void {
  if (daemonShutdown) {
    void daemonShutdown(1).catch(() => process.exit(1));
    return;
  }
  releasePidFileIfOwned(PID_FILE, process.pid);
  clearDaemonStampsIfUnheld();
  process.exit(1);
}

export function stopManagedSessionHeartbeat(
  sessionId: string | undefined,
): void {
  heartbeatSupervisor.stopSession(sessionId);
}

export function ensureManagedSessionHeartbeat(
  sessionId: string,
  source?: "transcript",
): void {
  heartbeatSupervisor.ensureSession(sessionId, source);
}

function sessionRegistryProcessAlive(sessionId: string): boolean {
  try {
    const reg = JSON.parse(
      fs.readFileSync(
        path.join(CONFIG_DIR, "session-registry", `${sessionId}.json`),
        "utf-8",
      ),
    );
    return typeof reg.pid === "number" && isProcessRunning(reg.pid);
  } catch {
    return false;
  }
}

export const runHeartbeatFlush = () => heartbeatSupervisor.runFlush();

export function heartbeatFlushHostForTests(): HeartbeatFlushHost {
  return createHeartbeatFlushHost();
}

export const edgeSupervisorForTests = heartbeatSupervisor;

export async function runBounded<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
  label = "bounded worker",
): Promise<void> {
  const describe = (item: T): string =>
    typeof item === "string"
      ? item
      : (JSON.stringify(item)?.slice(0, 200) ?? String(item));
  // One failed item is logged and the rest still run.
  await mapLimit(items, concurrency, async (item) => {
    try {
      await fn(item);
    } catch (err) {
      log(
        `${label} failed for ${describe(item)}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  });
}

// Deterministically place a session in one of `mod` buckets — used to spread the
// per-session health check across flush ticks instead of running the whole fleet
// on one tick.
export function heartbeatHealthCheckBucket(
  sessionId: string,
  mod: number,
): number {
  let h = 0;
  for (let i = 0; i < sessionId.length; i++)
    h = (h * 31 + sessionId.charCodeAt(i)) >>> 0;
  return h % mod;
}

// The slow fleet-hygiene half of the heartbeat tick — everything that may block
// for minutes and therefore must never share a guard with the liveness send.
async function runHeartbeatMaintenance(): Promise<void> {
  const sync = syncServiceRef;
  if (!sync) return;
  // One inversion of the conversation cache serves the whole pass.
  const cache = conversationCacheRef;
  const reverse = cache ? buildReverseConversationCache(cache) : {};
  const ids = currentHeartbeatSessions(
    managedHeartbeatSessions,
    cache,
    appServerConversations,
    persistedAppServerThreads,
    reverse,
  );
  const tick = heartbeatMaintenanceCount++;

  // Self-heal pass (local): reconcile a status latched on a lost hook transition
  // against the transcript/pane. Sharded by session so only ~1/N of the fleet
  // runs each tick (every session every N ticks ≈ 90s), and bounded so the tmux
  // captures stay gentle. heartbeatHealthCheck also reconstitutes a session whose
  // tmux has vanished.
  const phase = tick % HEALTH_CHECK_EVERY_N_HEARTBEATS;
  const due = ids.filter(
    (id) =>
      heartbeatHealthCheckBucket(id, HEALTH_CHECK_EVERY_N_HEARTBEATS) === phase,
  );
  // Bounded, not serial: each reconcile may await a transcript prime after a
  // restart, and the health checks below wait for all of them.
  await runBounded(due, 4, (sessionId) =>
    reconcileStatusFromTranscript(sessionId, sync, reverse).catch(() => {}),
  );
  await runBounded(due, 5, (sessionId) =>
    heartbeatHealthCheck(sessionId, reverse).catch(() => {}),
  );

  if (Number.isFinite(REAP_EVERY_N_FLUSHES)) {
    if (tick % REAP_EVERY_N_FLUSHES !== 0)
      await runHibernationPass({}, true).catch((e) =>
        log(`[HIBERNATE] pass error: ${String(e)}`),
      );
  }
  // Conservative reap of long-idle orphan terminals — gentle (capped per pass)
  // and logged to a dedicated reaper.log. See reapIdleOrphanTerminals.
  if (tick % REAP_EVERY_N_FLUSHES === 0) {
    await reapIdleOrphanTerminals().catch((e) =>
      log(`[REAPER] pass error: ${(e as Error)?.message ?? e}`),
    );
    // Same cadence as the reaper, and deliberately after it: a session the
    // reaper just retired is not a live session the cap has to park.
    await runHibernationPass().catch((e) =>
      log(`[HIBERNATE] pass error: ${(e as Error)?.message ?? e}`),
    );
    await migrateLegacyPanesToFleet().catch((e) =>
      log(`[CC-FLEET] migration pass error: ${(e as Error)?.message ?? e}`),
    );
    // And the browser engines those agents left behind (engineReap.ts).
    await reapOrphanEngines().catch((e) =>
      reaperLog(`engine reap failed: ${(e as Error)?.message ?? e}`, false),
    );
    // And the pool simulators nobody holds (sim/reap.ts).
    await reapIdleSimulators().catch((e) =>
      reaperLog(`simulator reap failed: ${(e as Error)?.message ?? e}`, false),
    );
  }

  // Keep each session's working tree recoverable from another machine. See
  // sweepWipSnapshots.
  if (tick % WIP_SNAPSHOT_EVERY_N_FLUSHES === 0) {
    await sweepWipSnapshots(ids).catch((e) =>
      log(`[WIP] pass error: ${(e as Error)?.message ?? e}`),
    );
  }

  // Keep every repo's origin real, fetched, and measured; un-retires wip pushes
  // when a repaired remote makes them possible again. See sweepGitPlaneFleet.
  // Runs right after the wip sweep on its own cadence so a repair this tick is
  // already usable by the next wip pass. Fetch frequency is gated inside the
  // engine (per-repo interval), so this cadence only bounds repair latency.
  if (tick % GIT_PLANE_EVERY_N_FLUSHES === 0) {
    await sweepGitPlaneFleet(ids).catch((e) =>
      log(`[GITPLANE] pass error: ${(e as Error)?.message ?? e}`),
    );
  }

  // Reflog tail fallback: the watchers report within a second; this catches
  // anything they missed at the flush cadence. See pollGitActivity.
  await pollGitActivity().catch((e) =>
    log(`[GITACTIVITY] poll error: ${(e as Error)?.message ?? e}`),
  );
}

// ─── Working-tree snapshots ────────────────────────────────────────────────
// A session reparented onto another machine gets a plain `git clone` of its
// remote, so it lands on the DEFAULT branch holding only PUSHED work — the
// agent's uncommitted edits, untracked files and unpushed commits stay behind
// (ct-38955, ct-38956). The destination cannot fetch what was never published,
// and it cannot ask this machine for it: a reparent is driven entirely from the
// destination, and the source may be a closed laptop by then.
//
// So the source publishes continuously instead. Each pass captures the tree as a
// dangling commit and force-pushes it to a hidden ref (see wipSnapshot.ts —
// non-destructive, secrets excluded by .gitignore, never touches a real branch).
// The work is then already on the remote when a pull happens, which is what lets
// the whole flow work with the source offline.
//
// Gentle by construction, because this runs for every managed session forever:
//   - the tree hash gates the push, so an unchanged tree costs one local
//     commit-tree and NO network. A session between turns is the common case.
//   - passes are ~5min apart and bounded to a few concurrent snapshots.
//   - every git call is async; a sync exec here would block the daemon's loop
//     past the watchdog's stale-heartbeat threshold on a large repo.
const WIP_SNAPSHOT_EVERY_N_FLUSHES = 10; // ~5 min (flush = 30s), same cadence as the reaper
const GIT_PLANE_EVERY_N_FLUSHES = 10; // ~5 min repair latency; fetches self-gate to ~10 min per repo
const LEVEL_SWEEP_INTERVAL_MS = 60_000; // how stale a shared checkout may get behind its upstream

// ─── Orphan terminal reaper ────────────────────────────────────────────────
// The daemon keeps a warm tmux terminal per managed session and (deliberately)
// never auto-kills idle ones, so every conversation ever resumed leaves a
// cc-resume-* / cx-resume-* terminal behind, and every started one a
// cc-<agent>-<conv> pane. They accumulate without bound and, once re-adopted on
// a restart, re-float a stale "working" into the inbox.
//
// Two candidate classes, differing ONLY in the extra hide-state gate:
//   - cc-resume-* / cx-resume-*: a warm re-resume shell. Reaped on the idle
//     signals once it waits on nothing (reapPaneEligibility) — clicking the
//     session cold-resumes it, so nothing is lost.
//   - any other codecast-stamped pane (@codecast_session_id /
//     @codecast_conversation_id): the session's PRIMARY terminal. Reaped only
//     when its conversation is already out of the inbox — stashed, dismissed or
//     killed. A conversation VISIBLE in the inbox is never auto-reaped, however
//     long it has been idle, because the user is still holding it.
//
// This reaps a terminal ONLY when multiple independent ground-truth signals agree
// it is finished, and writes every kill to a dedicated reaper.log so the action is
// auditable. The signals (all must pass):
//   - no transcript activity for REAP_IDLE_MS (the newest real message; mtime only
//     as the fast path when it is itself old — an idle agent touches its file
//     hourly, see transcriptIdleMs) — long-quiet, which a genuine long-running
//     tool never is (real tools finish in minutes)
//   - the LIVE pane reads "idle" (classifyTmuxLiveState is a positive whitelist;
//     a spinner / "esc to interrupt" / any modal reads non-idle and is skipped)
//   - the transcript tail shows a COMPLETED turn (classifyTranscriptTail === idle;
//     a pending tool_use or an open AskUserQuestion reads "active" and is skipped)
//   - the pane is RE-checked in the instant before the kill (TOCTOU guard)
// A reaped session loses only its warm process — the full transcript is on disk,
// so it cold-resumes on click. The kill first removes the session from the
// heartbeat / pane-tracking sets so heartbeatHealthCheck can't reconstitute it.
// Same rule as LOG_FILE: a test that exercises a teardown must not append fake
// kills to the real audit log, which is the one place the machine records why a
// pane died.
const REAPER_LOG_FILE =
  process.env.NODE_ENV === "test"
    ? path.join(process.env.TMPDIR || "/tmp", "codecast-test-reaper.log")
    : path.join(CONFIG_DIR, "reaper.log");
const REAPER_LOG_MAX_BYTES = 1_000_000;
const REAP_IDLE_MS = 5 * 60 * 60 * 1000; // 5h of no transcript activity
// The higher bar a DANGLING USER TURN must clear (measured from the last real
// message, never mtime). See danglingUserTurnIsReapable.
const REAP_DANGLING_TURN_IDLE_MS = 24 * 60 * 60 * 1000;
const REAP_MAX_PER_PASS = 3; // gentle drain; first kills stay observable
const REAP_EVERY_N_FLUSHES = 10; // ~5 min between passes (flush = 30s)
const REAP_TMUX_PREFIXES = ["cc-resume-", "cx-resume-"];
// Both codecast stamps + name in ONE tmux call, so identifying every candidate
// costs one exec per pass instead of one show-options per pane.
//
// The separator must be PRINTABLE. tmux rewrites control characters in format
// output to `_`, and it does so exactly when the caller is NOT inside tmux —
// which is the daemon, always (launchd). The tab this used to use came back as
// `_`, welding all three fields into one string: every row parsed as a pane
// named `cc-resume-abc_<sessionid>_<convid>`, which matches no live pane, so
// every kill silently missed and no stamped pane was ever identified. The name
// goes LAST because it is the only human-named field, so a stray separator in
// it re-joins instead of shifting the stamps.
const REAP_FIELD_SEP = "|";
// Pane facts ride the same call: the foreground command and its pid, whether
// tmux holds the pane dead, clients, layout and the time of last OUTPUT
// (window_activity; session_activity only moves on client input and read 63
// minutes stale on a pane printing that second).
const REAP_LIST_FORMAT = [
  "#{@codecast_session_id}",
  "#{@codecast_conversation_id}",
  "#{session_attached}",
  "#{window_activity}",
  "#{session_windows}",
  "#{window_panes}",
  "#{pane_pid}",
  "#{pane_dead}",
  "#{pane_current_command}",
  "#{session_name}",
].join(REAP_FIELD_SEP);
const REAP_FIELD_COUNT = 10;

function reaperLog(message: string, mirror = true): void {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  try {
    // Nothing rotates this file, and the per-pass summary appends every ~5 min
    // forever — keep the tail, drop the oldest half once it gets large.
    if (fs.statSync(REAPER_LOG_FILE).size > REAPER_LOG_MAX_BYTES) {
      const kept = fs
        .readFileSync(REAPER_LOG_FILE, "utf8")
        .slice(-REAPER_LOG_MAX_BYTES / 2);
      fs.writeFileSync(REAPER_LOG_FILE, kept.slice(kept.indexOf("\n") + 1));
    }
  } catch {}
  try {
    fs.appendFileSync(REAPER_LOG_FILE, line);
  } catch {}
  // Mirror to daemon.log (and the server log feed) at warn — a kill is notable.
  // The per-pass summary passes mirror=false: it fires every ~5 min and would
  // swamp the feed, but belongs in reaper.log where the kills are.
  if (mirror) log(`[REAPER] ${message}`, "warn");
}

export type ReapCandidate = {
  tmux: string;
  /** From @codecast_session_id, when the pane carries it. */
  sessionId: string | null;
  /** From @codecast_conversation_id, when the pane carries it. */
  convId: string | null;
  /** "stamped" panes also need a hide state; both kinds keep a session that is waiting on something. */
  kind: "resume" | "stamped";
  /** What tmux reports about the pane itself; null when a field did not parse. */
  pane?: ReapPaneFacts | null;
};

export type ReapPaneFacts = {
  attached: number;
  /** Epoch ms of the pane's last output. */
  activityMs: number;
  windows: number;
  panes: number;
  pid: number;
  dead: boolean;
  command: string;
};

// One `tmux list-sessions` row: the two codecast stamps + name (see
// REAP_LIST_FORMAT). Returns null for a pane this daemon has no business
// touching — neither a resume shell nor codecast-stamped. Unset user options
// expand to the empty string; a tmux too old to expand `#{@opt}` hands the
// placeholder back verbatim, or emits the bare name with no separators at all.
// Both read as "no stamps", so a pane goes uncollected rather than misidentified.
export function parseReapCandidateRow(row: string): ReapCandidate | null {
  const parts = row.split(REAP_FIELD_SEP);
  // Fewer fields than the format emits means the separators never survived:
  // take the whole row as the name and treat it as unstamped.
  const [name, sessionId, convId] =
    parts.length < REAP_FIELD_COUNT
      ? [row, "", ""]
      : [
          parts.slice(REAP_FIELD_COUNT - 1).join(REAP_FIELD_SEP),
          parts[0],
          parts[1],
        ];
  const pane =
    parts.length < REAP_FIELD_COUNT
      ? null
      : parseReapPaneFacts(parts.slice(2, REAP_FIELD_COUNT - 1));
  const tmux = (name ?? "").trim();
  if (!tmux) return null;
  const unexpanded = (v: string) => v.includes("#{");
  const stampedSession = (sessionId ?? "").trim();
  const stampedConv = (convId ?? "").trim();
  const stampedSessionId =
    stampedSession && !unexpanded(stampedSession) ? stampedSession : null;
  const stampedConvId =
    stampedConv && !unexpanded(stampedConv) ? stampedConv : null;
  if (REAP_TMUX_PREFIXES.some((p) => tmux.startsWith(p))) {
    return {
      tmux,
      sessionId: stampedSessionId,
      convId: stampedConvId,
      kind: "resume",
      pane,
    };
  }
  if (stampedSessionId || stampedConvId) {
    return {
      tmux,
      sessionId: stampedSessionId,
      convId: stampedConvId,
      kind: "stamped",
      pane,
    };
  }
  return null;
}

function parseReapPaneFacts(f: string[]): ReapPaneFacts | null {
  const [attached, activity, windows, panes, pid, dead] = f
    .slice(0, 6)
    .map((v) => (/^\d+$/.test(v.trim()) ? Number(v) : NaN));
  const command = (f[6] ?? "").trim();
  if (
    [attached, activity, windows, panes, pid, dead].some(Number.isNaN) ||
    !command ||
    command.includes("#{")
  )
    return null;
  return {
    attached,
    activityMs: activity * 1000,
    windows,
    panes,
    pid,
    dead: dead === 1,
    command,
  };
}

// Login shells tmux reports as the foreground command once an agent exits.
const EXITED_AGENT_SHELLS = new Set([
  "bash",
  "zsh",
  "sh",
  "fish",
  "dash",
  "ksh",
  "tcsh",
  "csh",
]);
// A dead pane must print nothing for this long before it goes: long enough to
// outlast any resume the daemon starts in it, short enough that a night of
// finished agents does not pile up (250 of them held a load average of 245 on
// 2026-09-17).
export const DEAD_PANE_QUIET_MS = 30 * 60 * 1000;
// Killing a pane that runs nothing costs no agent anything, so this cap is
// about pacing the log, not caution.
const DEAD_PANE_MAX_PER_PASS = 20;

/**
 * Has the agent in this pane exited? Structural, from tmux alone: the pane is
 * dead, or its foreground program is a bare login shell. Transcript age cannot
 * answer this. A live agent idle at its prompt has an old transcript too, and
 * reading one as the other killed a scheduled run mid delivery (2026-09-17).
 */
export function paneAgentExited(p: ReapPaneFacts): boolean {
  return p.dead || EXITED_AGENT_SHELLS.has(p.command.replace(/^-/, ""));
}

/**
 * Why a pane whose agent exited must stay, or null when it may go. The kill
 * takes the whole tmux session, so it must be one pane nobody is attached to;
 * the shell must run nothing (a script the human started keeps it); no resume
 * or delivery may be headed for it; and it must have printed nothing for
 * DEAD_PANE_QUIET_MS. `children` is null when the process table could not be
 * read, which blocks: a failed read answers nothing.
 */
export function deadPaneReapBlock(
  p: ReapPaneFacts,
  facts: { now: number; children: number | null; deliveryActive: boolean },
): string | null {
  if (p.windows !== 1 || p.panes !== 1) return "multi-pane";
  if (p.attached > 0) return "attached";
  if (facts.children === null) return "children-unknown";
  if (facts.children > 0) return "shell-busy";
  if (facts.deliveryActive) return "delivery-active";
  if (facts.now - p.activityMs < DEAD_PANE_QUIET_MS) return "dead-recent";
  return null;
}

/** Child processes of a pane's shell, or null when `pgrep` could not answer. */
async function paneChildCount(pid: number): Promise<number | null> {
  try {
    const { stdout } = await _execFileAsync("pgrep", ["-P", String(pid)], {
      timeout: 4000,
    });
    return String(stdout)
      .split("\n")
      .filter((l) => l.trim()).length;
  } catch (err) {
    // pgrep exits 1 when it matched nothing: that is an answer, zero.
    return (err as { code?: unknown })?.code === 1 ? 0 : null;
  }
}

// Whether an idle pane may be reaped. A stamped (primary-terminal) pane's
// conversation must also be hidden: killed, stashed and dismissed all mean the
// user has taken the card out of their inbox; anything still visible there is
// off limits regardless of idle time, and a PINNED card is visible even when
// killed (see shouldShowInInbox). Unknown lifecycle fails CLOSED — the opposite
// of the resurrection gate, because here the cautious move is to leave the
// agent running.
export type StampedPaneReapFacts = {
  /** The daemon's last sent status: "waiting" = open background work, "dormant" = a machine wakes it. */
  agentStatus?: AgentStatus;
  /** The last settle found background tasks still running (hasOpenBackgroundWork). */
  openBackgroundWork: boolean;
  /** Undelivered messages are queued for the conversation. */
  pendingMessages: boolean;
  /** A resume or a delivery is landing in the pane right now. */
  deliveryActive: boolean;
  /** A subagent of this session is still writing its own transcript. */
  subagentsLive: boolean;
  /** Hibernation or a send holds the tmux target. */
  targetLocked: boolean;
  /** Since the session was last resumed; a fresh resume has produced nothing to judge yet. */
  resumedAgoMs: number;
};

// Out of the inbox is necessary, not sufficient, and a resume pane has no inbox
// gate at all. A session of either kind that is WAITING on something keeps its
// process, because the wait lives inside it:
// open background work (a Monitor or a background task dies with the agent),
// a declared machine wake, queued messages nobody has delivered, a delivery
// landing this instant, a live subagent, a tmux target another path holds, or
// a resume still settling. The same facts hibernation refuses on, read from
// the same sources, so the two teardowns cannot disagree about what "waiting"
// means. A resumed session waiting 5h on a background build is idle to every
// signal above this gate, so skipping it for resume panes killed the build
// (2026-09-29, twice in one day).
export function reapPaneEligibility(
  kind: ReapCandidate["kind"],
  lifecycle: ConversationLifecycle | null | undefined,
  facts?: StampedPaneReapFacts,
): { eligible: boolean; reason: string | null } {
  if (kind === "stamped") {
    const hide = stampedPaneHideReason(lifecycle);
    if (hide) return { eligible: false, reason: hide };
  }
  if (!facts) return { eligible: true, reason: null };
  if (facts.agentStatus === "waiting" || facts.openBackgroundWork)
    return { eligible: false, reason: "open-background-work" };
  if (facts.agentStatus === "dormant")
    return { eligible: false, reason: "dormant" };
  if (facts.pendingMessages)
    return { eligible: false, reason: "pending-messages" };
  if (facts.deliveryActive)
    return { eligible: false, reason: "delivery-active" };
  if (facts.subagentsLive) return { eligible: false, reason: "live-subagents" };
  if (facts.targetLocked)
    return { eligible: false, reason: "in-flight-messages" };
  if (facts.resumedAgoMs < HIBERNATE_RESUME_GRACE_MS)
    return { eligible: false, reason: "recently-resumed" };
  return { eligible: true, reason: null };
}

function stampedPaneHideReason(
  lifecycle: ConversationLifecycle | null | undefined,
): string | null {
  // "Absent hide fields" is NOT "not hidden". The status-only fallback carries no
  // hide state at all, and reading its silence as "inbox-visible" would put a lie
  // in the audit log (killed conversations reported as visible-and-skipped) while
  // the stamped reaper silently no-ops against an undeployed backend. Demand that
  // the state was actually fetched.
  if (!lifecycle || !lifecycle.hideStateKnown) return "hide-state-unknown";
  if (lifecycle.inboxPinnedAt) return "pinned";
  const hidden = !!(
    lifecycle.inboxKilledAt ||
    lifecycle.inboxStashedAt ||
    lifecycle.inboxDismissedAt
  );
  return hidden ? null : "inbox-visible";
}

/**
 * Rescues the ONE case where `transcript=active` blocks a reap forever.
 *
 * classifyTranscriptTail reads a trailing user turn as "active" — it is the
 * agent's move — with no staleness dimension. When an agent dies or wedges
 * mid-turn, the transcript is frozen with the user's unanswered prompt last, so
 * the tail reads "active" for all eternity and the pane is permanently
 * un-reapable. That is the unbounded accumulator: 25 of this machine's 267 idle
 * Claude transcripts (~9%) are stuck exactly this way, some 682h old.
 *
 * A dead agent is not mid-turn. So a DANGLING user turn reaps once every
 * independent signal agrees it is abandoned: the live pane already reads idle
 * (guaranteed by reapBlockReason's ordering, passed explicitly so this decision
 * is complete on its own), and the last real message is older than the raised
 * REAP_DANGLING_TURN_IDLE_MS bar — measured from the MESSAGE timestamp, because
 * mtime lies (see transcriptTailLastRealTimestamp).
 *
 * A pending tool_use still blocks at any age: that is real in-flight work. No
 * timestamp → no honest clock → keep blocking. The fix lives here rather than in
 * classifyTranscriptTail because the status-reconcile path depends on the
 * classifier's current semantics.
 *
 * A PENDING AskUserQuestion looks EXACTLY like a dangling user turn and must be
 * excluded separately. Claude Code buffers the AUQ tool_use out of the JSONL
 * until it is answered (see extractPendingToolUseFromTail), so while a question
 * waits, the newest message physically in the transcript is the previous,
 * already-resolved tool_result — a `user` turn. lastRealRole cannot see the
 * question, and the pane classifier's modal detection is regex on footer copy,
 * one release away from letting a live question-blocked session be killed. So we
 * consult the ask-input sidecar directly — see askUserQuestionStillPending.
 */
export function danglingUserTurnIsReapable(input: {
  turn: TranscriptTurnState;
  lastRealRole: "user" | "assistant" | null;
  lastRealTimestampMs: number | null;
  /** mtime of ~/.codecast/ask-input/<session>.json, or null when absent. */
  askSidecarMtimeMs: number | null;
  paneIdle: boolean;
  now: number;
}): boolean {
  if (input.turn !== "active") return false;
  if (input.lastRealRole !== "user") return false;
  if (!input.paneIdle) return false;
  if (input.lastRealTimestampMs === null) return false;
  if (
    askUserQuestionStillPending(
      input.askSidecarMtimeMs,
      input.lastRealTimestampMs,
    )
  )
    return false;
  return input.now - input.lastRealTimestampMs >= REAP_DANGLING_TURN_IDLE_MS;
}

/**
 * Whether an AskUserQuestion is still waiting on the user, judged by ORDERING
 * rather than existence.
 *
 * The sidecar is written when the question is asked and is NEVER deleted —
 * readAskUserQuestionInput copes via a 5-minute mtime window, and this machine
 * has 123 of them going back to June. So "a sidecar exists" is nearly meaningless
 * (it blocked 5 of 23 stuck panes here, 3 of whose questions were answered weeks
 * ago) and gets monotonically worse as sessions accumulate one each — it would
 * quietly retire this escape hatch altogether.
 *
 * Ordering is the honest signal: answering a question flushes the buffered turn
 * AND appends the user's answer, so the transcript gains a message NEWER than the
 * sidecar. A sidecar newer than the last real message therefore means the
 * question was asked and nothing has happened since — still pending. On the same
 * 23 panes this correctly protects exactly 2, both genuinely abandoned mid-question.
 *
 * KNOWN INERT SHAPES — strictly better than the pane regex alone, but not total:
 *   - a stale sidecar from an ANSWERED earlier question masks a LATER pending one
 *     whose own write never happened: codecast-status.sh skips the write when the
 *     tool_input carries an empty `questions` array (statusHook.ts), and the hook
 *     can also lose it to its own timeout. The mask reads as "pending" — the SAFE
 *     direction (we decline to reap), so it costs a leaked pane, not a killed
 *     question.
 *   - a session running WITHOUT the codecast status hook writes no sidecar at all,
 *     so it has no protection here beyond the pane classifier.
 * Closing either needs a signal the agent emits unconditionally while blocked;
 * the sidecar is the best one that exists today.
 */
export function askUserQuestionStillPending(
  sidecarMtimeMs: number | null,
  lastRealTimestampMs: number | null,
): boolean {
  if (sidecarMtimeMs === null) return false;
  if (lastRealTimestampMs === null) return true; // can't order them → assume pending
  return sidecarMtimeMs > lastRealTimestampMs;
}

// Collapse a skip reason into a stable bucket for the per-pass summary — the raw
// reasons embed the exact idle age ("active-37min"), which would give every pane
// its own tally line.
export function reapSkipBucket(reason: string): string {
  return reason.startsWith("active-") ? "active" : reason;
}

// "pane=busy×3, no-transcript×8" — commonest first, so the reason the reaper is
// doing nothing is the first thing on the line.
export function summarizeReapSkips(reasons: string[]): string {
  if (reasons.length === 0) return "none";
  const counts = new Map<string, number>();
  for (const r of reasons) {
    const bucket = reapSkipBucket(r);
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([bucket, n]) => `${bucket}×${n}`)
    .join(", ");
}

// Resolve the full session id for a cc-resume-* terminal. The tmux name carries
// only an 8-char prefix, so prefer the authoritative @codecast_session_id option,
// then fall back to globbing the transcript by that prefix. Returns null when the
// session can't be identified — in which case it is NEVER killed.
async function resolveReapSessionId(tmux: string): Promise<string | null> {
  const opt = await getTmuxSessionOption(tmux, "@codecast_session_id");
  if (opt && opt.trim()) return opt.trim();
  const prefix = REAP_TMUX_PREFIXES.reduce(
    (s, p) => (s.startsWith(p) ? s.slice(p.length) : s),
    tmux,
  );
  if (!prefix || prefix.length < 8) return null;
  const claudeDir = path.join(process.env.HOME || "", ".claude", "projects");
  try {
    for (const dir of await fs.promises.readdir(claudeDir, {
      withFileTypes: true,
    })) {
      if (!dir.isDirectory()) continue;
      const found = (
        await fs.promises.readdir(path.join(claudeDir, dir.name))
      ).find((f) => f.startsWith(prefix) && f.endsWith(".jsonl"));
      if (found) return found.replace(/\.jsonl$/, "");
    }
  } catch {}
  return null;
}

// findSessionFile walks every ~/.claude/projects dir with sync readdir (~4.5ms on
// a miss) and the reaper now calls it per candidate per pass. Cache the resolved
// transcript across passes, revalidated with a single statSync; a moved/deleted
// file falls back to the full walk. Reaper-local on purpose — findSessionFile has
// many other callers whose freshness assumptions we're not touching.
const reapTranscriptCache = new Map<string, SessionFileInfo>();
// Misses need caching more than hits do: "no-transcript" is the DOMINANT skip
// bucket, and each one paid the full walk every pass forever. TTL'd rather than
// permanent so a transcript that shows up later (a resume materializing one) is
// still found within half an hour.
const reapTranscriptMisses = new Map<string, number>();
const REAP_TRANSCRIPT_MISS_TTL_MS = 30 * 60 * 1000;

function findReapTranscript(
  sessionId: string,
  now: number = Date.now(),
): SessionFileInfo | null {
  const cached = reapTranscriptCache.get(sessionId);
  if (cached) {
    try {
      fs.statSync(cached.path);
      return cached;
    } catch {
      reapTranscriptCache.delete(sessionId);
    }
  }
  const missedAt = reapTranscriptMisses.get(sessionId);
  if (missedAt !== undefined && now - missedAt < REAP_TRANSCRIPT_MISS_TTL_MS)
    return null;
  // staleOk: a missed transcript just defers reap classification to a later
  // pass (and this path already TTLs its misses for half an hour).
  const found = findSessionFile(sessionId, { staleOk: true });
  if (found) {
    reapTranscriptCache.set(sessionId, found);
    reapTranscriptMisses.delete(sessionId);
  } else {
    reapTranscriptMisses.set(sessionId, now);
  }
  return found;
}

// mtime of the pending-AskUserQuestion sidecar, or null when the session never
// asked one. See askUserQuestionStillPending for why mtime and not existence.
// Async because both callers run on the maintenance tick.
async function askInputSidecarMtimeMs(
  sessionId: string,
): Promise<number | null> {
  if (!isSafeStatusSessionId(sessionId)) return null;
  try {
    return (
      await fs.promises.stat(path.join(ASK_INPUT_DIR, `${sessionId}.json`))
    ).mtimeMs;
  } catch {
    return null;
  }
}

// `tmux list-panes -s -t <sess>` emits one line per pane across ALL windows.
// killTmuxSessionAndTree takes the whole tmux SESSION, while every reap gate only
// inspects :0.0 — so a second window or a split (the user's own shell, or another
// live agent) would die on the strength of one idle pane's evidence. Exactly one
// pane means what we inspected is all there is. Unparseable output → not single
// (fail closed).
export function tmuxSessionIsSinglePane(listPanesStdout: string): boolean {
  const panes = listPanesStdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  return panes.length === 1;
}

// The idle clock of a LIVE agent at its prompt. File mtime lies upward: an idle
// Claude Code process refreshes its transcript's mtime about hourly with no new
// content (2026-09-19: 104 of the 117 transcripts touched in one hour belonged
// to live idle panes whose newest real message was 14 to 36 hours old), so a
// clock read from mtime alone called every parked session "active" and the
// reaper retired nothing for a day while 120 agents held 43 GB. The newest REAL
// message is the honest clock; mtime is only the fallback when no message
// carries a timestamp (a codex transcript, a tail of meta lines). This measures
// idleness, never liveness: whether the agent is mid-turn is the pane's and the
// tail's call, and the delivery gates in reapPaneEligibility cover the
// instant between an injected message and the agent's first line about it.
export function transcriptIdleMs(input: {
  mtimeMs: number;
  lastRealTimestampMs: number | null;
  now: number;
}): number {
  if (input.lastRealTimestampMs === null) return input.now - input.mtimeMs;
  return input.now - input.lastRealTimestampMs;
}

// The reason a terminal is NOT safe to reap, or null if it passed every gate.
// On success returns the resolved transcript path + idle age so the caller need
// not re-scan. Cheapest gates first (idle-age before the pane/tail reads).
async function reapBlockReason(
  sessionId: string,
  tmux: string,
  now: number,
): Promise<{ reason: string } | { reason: null; idleHours: number }> {
  const file = findReapTranscript(sessionId, now);
  if (!file) return { reason: "no-transcript" };
  const classifyTail = classifyTranscriptTailFor(file.agentType);
  if (!classifyTail) return { reason: `agent=${file.agentType}` };
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(file.path).mtimeMs;
  } catch {
    return { reason: "stat-failed" };
  }
  // An old mtime is old for real (a file is never older than its newest line),
  // so it stays the free fast path. A young one proves nothing and is checked
  // against the content — see transcriptIdleMs.
  let tail: string | null = null;
  let idleMs = now - mtimeMs;
  if (idleMs < REAP_IDLE_MS) {
    try {
      tail = readFileTailSync(file.path);
    } catch {
      return { reason: "tail-read-failed" };
    }
    idleMs = transcriptIdleMs({
      mtimeMs,
      lastRealTimestampMs: transcriptTailLastRealTimestamp(tail),
      now,
    });
    if (idleMs < REAP_IDLE_MS)
      return { reason: `active-${Math.round(idleMs / 60000)}min` };
  }
  let pane: string;
  try {
    ({ stdout: pane } = await tmuxExec(
      ["capture-pane", "-p", "-J", "-t", tmux + ":0.0", "-S", "-25"],
      { timeout: 4000 },
    ));
  } catch {
    return { reason: "pane-capture-failed" };
  }
  const live = classifyLivePaneFor(file.agentType, pane);
  if (live !== "idle") return { reason: `pane=${live}` };
  if (tail === null) {
    try {
      tail = readFileTailSync(file.path);
    } catch {
      return { reason: "tail-read-failed" };
    }
  }
  const turn = classifyTail(tail);
  let idleHours = Math.round(idleMs / 3600000);
  if (turn !== "idle") {
    const lastRealTimestampMs = transcriptTailLastRealTimestamp(tail);
    const askSidecarMtimeMs = await askInputSidecarMtimeMs(sessionId);
    const reapable = danglingUserTurnIsReapable({
      turn,
      lastRealRole: transcriptTailLastRealRole(tail),
      lastRealTimestampMs,
      askSidecarMtimeMs,
      paneIdle: true, // established above — we only reach here when live === "idle"
      now,
    });
    if (!reapable) {
      // Name the AUQ case separately: "transcript=active" on a session that is
      // actually waiting on a question is the misleading log line that hid this.
      return askUserQuestionStillPending(askSidecarMtimeMs, lastRealTimestampMs)
        ? { reason: "pending-question" }
        : { reason: `transcript=${turn}` };
    }
    // Report the age the DECISION used. mtime can be far younger than the content
    // (metadata touches), and logging "idle=16h" for a 325h-dead turn would make
    // the reap look reckless in the audit log.
    idleHours = Math.max(
      idleHours,
      Math.round((now - lastRealTimestampMs!) / 3600000),
    );
  }
  return { reason: null, idleHours };
}

// The one teardown, used for two reasons. A REAP retires a terminal nobody is
// coming back to; a HIBERNATE parks a healthy session to give the machine back
// its resources. Everything up to the kill is identical — that is the point of
// sharing it — and only two things differ after: the status left behind, and
// whether the session keeps beating.
async function reapOneTerminal(
  sessionId: string,
  tmux: string,
  convId: string | undefined,
  idleHours: number,
  opts: {
    gcWorktree?: boolean;
    parkAs?: "idle" | "hibernated";
    boundary?: HibernationBoundary;
    /** The kill-time recheck: why the pane must now survive, or null. Defaults to "an agent still idle at its prompt". */
    stillReapable?: () => Promise<string | null>;
  } = {},
): Promise<boolean> {
  if (opts.parkAs === "hibernated") {
    return opts.boundary
      ? parkHibernationTerminal(
          sessionId,
          tmux,
          convId,
          idleHours,
          opts.boundary,
        )
      : false;
  }
  // TOCTOU guard: re-confirm the pane is still reapable in the instant before the
  // kill. False here means the pane survived, so no caller may count or report a kill.
  const recheck =
    opts.stillReapable ??
    (async () => {
      const { stdout: pane } = await tmuxExec(
        ["capture-pane", "-p", "-J", "-t", tmux + ":0.0", "-S", "-25"],
        { timeout: 4000 },
      );
      const live = classifyLivePaneFor(detectSessionAgentType(sessionId), pane);
      return live === "idle" ? null : `pane became "${live}"`;
    });
  try {
    const why = await recheck();
    if (why) {
      reaperLog(`SKIP ${tmux} (${sessionId.slice(0, 8)}): ${why} at kill time`);
      return false;
    }
  } catch {
    reaperLog(`SKIP ${tmux} (${sessionId.slice(0, 8)}): recheck failed`);
    return false;
  }

  // Stop tracking BEFORE the kill so heartbeatHealthCheck can't see the vanished
  // tmux and reconstitute it.
  stopManagedSessionHeartbeat(sessionId);
  resumeSessionCache.delete(sessionId);
  stopCodexPermissionPoller(sessionId);
  // Leave a clean "finished" status rather than letting the heartbeat-staleness
  // path decay a frozen "working" into "stopped"/needs-attention. No session_error
  // (this is a tidy reap, not a crash).
  if (convId && syncServiceRef) {
    await syncServiceRef
      .updateSessionAgentStatus(convId, "idle")
      .catch(() => {});
  }
  // A dismissed or killed conversation's worktree goes with its terminal when
  // it holds no work (worktreeGc.ts); a stash is a park, and keeps it.
  const gcCwd = opts.gcWorktree ? await tmuxPaneCwd(tmux + ":0.0") : undefined;
  await killTmuxSessionAndTree(tmux);
  reaperLog(
    `REAPED ${tmux} session=${sessionId.slice(0, 8)} conv=${(convId || "?").slice(0, 12)} idle=${idleHours}h`,
  );
  if (gcCwd) {
    // Before its own tree: that release can take gcCwd away (releaseSessionMadeWorktrees).
    await releaseSessionMadeWorktrees(sessionId, gcCwd, log).catch((err) =>
      log(
        `[WORKTREE-GC] made-worktree release failed: ${String(err).slice(0, 120)}`,
      ),
    );
    const verdict = await releaseSessionWorktree(
      gcCwd,
      log,
      (p) =>
        syncServiceRef && convId
          ? syncServiceRef.isWorktreeShared(convId, p)
          : Promise.reject(new Error("No session roster")),
      runTreesInUseVia(liveWorkflowRunIds),
    ).catch((err) => ({
      action: "kept" as const,
      reason: String(err).slice(0, 120),
    }));
    reaperLog(
      `worktree ${verdict.action}${"reason" in verdict && verdict.reason ? ` (${verdict.reason})` : ""} for ${gcCwd}`,
      false,
    );
  }
  return true;
}

// Engine browsers outlive their agents until something reaps them, and only a
// `cast browser` start used to. Runs as a child so its tmux and ps reads stay
// off this loop; the verb throttles itself, so a slow tick costs nothing extra.
// `ended` names a session this daemon just killed: its tabs close at once.
async function reapOrphanEngines(ended?: string): Promise<void> {
  const { executablePath, args } = selfExecInfo(
    "browser",
    "reap",
    ...(ended ? ["--ended", ended] : []),
  );
  const { stdout } = await _execFileAsync(executablePath, args, {
    timeout: 60_000,
    env: scrubAgentEnv({ ...process.env }),
  });
  const line = String(stdout ?? "").trim();
  if (line) reaperLog(`engines: ${line}`);
}

async function reapIdleSimulators(): Promise<void> {
  if (
    process.platform !== "darwin" ||
    (!process.env.SIM_POOL && !fs.existsSync(poolFile()))
  )
    return;
  const { executablePath, args } = selfExecInfo("sim", "reap");
  const { stdout } = await _execFileAsync(executablePath, args, {
    timeout: 120_000,
    env: scrubAgentEnv({ ...process.env }),
  });
  for (const line of String(stdout ?? "").split("\n"))
    if (line.trim() && !/nothing to reap/.test(line))
      reaperLog(`simulators: ${line.trim()}`);
}

async function reapIdleOrphanTerminals(): Promise<void> {
  const now = Date.now();
  let candidates: ReapCandidate[];
  try {
    const { stdout } = await tmuxExec(
      ["list-sessions", "-F", REAP_LIST_FORMAT],
      { timeout: 5000 },
    );
    candidates = stdout
      .split("\n")
      .map(parseReapCandidateRow)
      .filter((c): c is ReapCandidate => c !== null);
  } catch {
    return;
  }
  if (candidates.length === 0) return;

  const convCache = readConversationCache();
  const skips: string[] = [];
  let reaped = 0,
    deadReaped = 0;
  for (const cand of candidates) {
    // An exited agent's pane is judged by tmux's facts, never the transcript,
    // and has its own pacing: it runs nothing, so no turn can be cut short.
    if (cand.pane && paneAgentExited(cand.pane)) {
      if (deadReaped >= DEAD_PANE_MAX_PER_PASS) {
        skips.push("dead:pass-cap");
        continue;
      }
      const sessionId =
        cand.sessionId ?? (await resolveReapSessionId(cand.tmux));
      if (!sessionId) {
        skips.push("unidentified");
        continue;
      } // never kill what we can't name
      const convId = cand.convId ?? convCache[sessionId];
      const pane = cand.pane;
      const block = async (p: ReapPaneFacts) =>
        deadPaneReapBlock(p, {
          now: Date.now(),
          children: await paneChildCount(p.pid),
          deliveryActive: productionHibernationIo.deliveryActive(
            sessionId,
            convId,
          ),
        });
      const reason = await block(pane);
      if (reason) {
        skips.push(`dead:${reason}`);
        continue;
      }
      const idleHours = Math.round((now - pane.activityMs) / 3600000);
      const killed = await reapOneTerminal(
        sessionId,
        cand.tmux,
        convId,
        idleHours,
        {
          stillReapable: async () => {
            const { stdout } = await tmuxExec(
              [
                "display-message",
                "-p",
                "-t",
                `=${cand.tmux}:0.0`,
                REAP_LIST_FORMAT,
              ],
              { timeout: 4000 },
            );
            const fresh = parseReapCandidateRow(
              stdout.split("\n")[0] ?? "",
            )?.pane;
            if (!fresh) return "pane facts unreadable";
            if (!paneAgentExited(fresh))
              return `an agent is running again (${fresh.command})`;
            return block(fresh);
          },
        },
      );
      if (killed) deadReaped++;
      else skips.push("dead:changed-at-kill");
      continue;
    }
    if (reaped >= REAP_MAX_PER_PASS) {
      skips.push("pass-cap");
      continue;
    }
    const sessionId = cand.sessionId ?? (await resolveReapSessionId(cand.tmux));
    if (!sessionId) {
      skips.push("unidentified");
      continue;
    } // never kill what we can't name
    const verdict = await reapBlockReason(sessionId, cand.tmux, now);
    if (verdict.reason !== null) {
      skips.push(verdict.reason);
      continue;
    }
    const convId = cand.convId ?? convCache[sessionId];
    // A stamped pane is the session's PRIMARY terminal — the one a human may be
    // attached to — so the whole tmux session must also be the single pane we
    // actually inspected. (cc-resume-* shells skip it: nobody attaches to them.)
    if (cand.kind === "stamped") {
      let panes: string;
      try {
        ({ stdout: panes } = await tmuxExec(
          [
            "list-panes",
            "-s",
            "-t",
            cand.tmux,
            "-F",
            "#{window_index}.#{pane_index}",
          ],
          { timeout: 4000 },
        ));
      } catch {
        skips.push("pane-list-failed");
        continue;
      }
      if (!tmuxSessionIsSinglePane(panes)) {
        skips.push("multi-pane");
        continue;
      }
    }
    const lifecycle =
      convId && syncServiceRef
        ? await syncServiceRef
            .getConversationLifecycle(convId, sessionId)
            .catch(() => null)
        : null;
    const eligibility = reapPaneEligibility(cand.kind, lifecycle, {
      // The in-memory status is empty after every daemon restart until the
      // session speaks again, and one waiting on a long workflow says nothing
      // for hours: fdf643a3 was reaped 2.7 minutes after a restart on
      // 2026-10-05, mid-workflow. Its status file still said "waiting".
      agentStatus: knownAgentStatus(sessionId),
      openBackgroundWork: hasOpenBackgroundWork(sessionId),
      pendingMessages: !!lifecycle?.hasPendingMessages,
      deliveryActive: productionHibernationIo.deliveryActive(sessionId, convId),
      subagentsLive: subagentActiveAgoMs(sessionId) !== Infinity,
      targetLocked:
        tmuxTargetLocks.has(cand.tmux) || tmuxTargetLocks.has(`=${cand.tmux}`),
      resumedAgoMs: now - (lastResumeAt.get(sessionId) ?? -Infinity),
    });
    if (!eligibility.eligible) {
      skips.push(eligibility.reason!);
      continue;
    }
    // A closed session keeps its worktree: it wakes into its own folder.
    const closed =
      !!lifecycle &&
      isClosedSession({
        inbox_closed_at: lifecycle.inboxClosedAt,
        inbox_dismissed_at: lifecycle.inboxDismissedAt,
        inbox_killed_at: lifecycle.inboxKilledAt,
      });
    const gcWorktree =
      cand.kind === "stamped" &&
      !closed &&
      !!(lifecycle?.inboxKilledAt || lifecycle?.inboxDismissedAt);
    if (
      await reapOneTerminal(sessionId, cand.tmux, convId, verdict.idleHours, {
        gcWorktree,
      })
    )
      reaped++;
    else skips.push("busy-at-kill");
  }
  // Every pass leaves a line: without it the skip reasons were invisible and a
  // reaper that had quietly stopped reaping looked identical to one with nothing
  // to do. File-only (mirror=false) — this fires every ~5 min.
  reaperLog(
    `pass: ${candidates.length} candidates, reaped ${reaped}, exited panes reaped ${deadReaped}, skipped: ${summarizeReapSkips(skips)}`,
    false,
  );
}
const hibernationEvidenceJobs = new Map<string, Promise<string | null>>();
// Jobs whose attempt passed its deadline. Such a job can never commit a park
// (beginCommit sees the cancelled reservation), so it stops counting against
// the per-pass fan-out: on a loaded machine a Convex read or a ps scan inside
// it can hang for many minutes, and five of those held every slot and refused
// every park as evidence-busy for a whole day (2026-10-09). It still holds its
// own session, and the ceiling below bounds how many hung reads pile up.
const abandonedEvidenceJobs = new Set<Promise<string | null>>();
const HIBERNATE_ABANDONED_EVIDENCE_MAX = 4 * HIBERNATE_MAX_PER_PASS;
const HIBERNATION_ATTEMPT_TIMEOUT_MS = 15_000;

function deferHibernationHookStop(
  sessionId: string,
  status: AgentStatus,
  replay: () => void,
): boolean {
  const expected = expectedHibernationExits.get(sessionId);
  if (!expected || status !== "stopped") return false;
  if (expected.phase === "committing") expected.replayStop = replay;
  return true;
}

export function publishHookStatus(
  sync: SyncService,
  conversationId: string,
  sessionId: string,
  data: HookStatusData,
  statusChanged: boolean,
  modeChanged = false,
  settleKindChanged = false,
): void {
  if (
    deferHibernationHookStop(sessionId, data.status, () =>
      publishHookStatus(
        sync,
        conversationId,
        sessionId,
        data,
        statusChanged,
        modeChanged,
        settleKindChanged,
      ),
    )
  )
    return;
  // settleKindChanged: the KIND of the settle can move while its status does
  // not — a boundary idle followed by a real idle, or two turns of a
  // background-task session that both settle as "waiting". Both must reach the
  // server, or the real settle inherits the boundary's exemption and the
  // second turn never announces (ct-49533).
  if (
    statusChanged ||
    modeChanged ||
    settleKindChanged ||
    pendingOpenTasksChanged(sessionId)
  ) {
    sendAgentStatus(
      sync,
      conversationId,
      sessionId,
      data.status,
      data.ts * 1000,
      data.permission_mode,
      undefined,
      { sessionBoundary: data.session_boundary },
    );
  } else pendingOpenTaskReports.delete(sessionId);
  if (data.status === "stopped" && statusChanged) {
    const restartTs = restartingSessionIds.get(sessionId);
    if (!restartTs || Date.now() - restartTs >= RESTART_GUARD_TTL_MS) {
      log(
        `[COMPLETE] conv=${conversationId.slice(0, 12)} sid=${sessionId.slice(0, 8)} via=hook-stopped`,
      );
      void sync.markSessionCompleted(conversationId).catch(logConvexFailure);
    }
  }
}
const HIBERNATION_PANE_FORMAT =
  "#{session_id}|#{pane_id}|#{pane_pid}|#{session_name}|#{session_attached}|#{@codecast_session_id}|#{@codecast_conversation_id}|#{pane_dead}";

// Why inspectHibernationTarget last refused a session, so a dry run can say
// which rule stopped a park instead of only "target-unverified". Written on
// the refusal, read by the preview on the same tick; bounded because a machine
// with thousands of sessions would otherwise keep every id forever.
const lastTargetRefusal = new Map<string, string>();
function refuseTarget(sessionId: string, reason: string): null {
  if (lastTargetRefusal.size > 2000) lastTargetRefusal.clear();
  lastTargetRefusal.set(sessionId, reason);
  return null;
}
/** The named reason, once. Absent when the refusal came from somewhere else. */
export function takeTargetRefusal(sessionId: string): string | null {
  const reason = lastTargetRefusal.get(sessionId) ?? null;
  lastTargetRefusal.delete(sessionId);
  return reason;
}

/**
 * The process in this pane that IS the agent, or null when nothing there
 * proves it. Either the pane's own process names the session on its command
 * line, or the pane holds exactly one other process and that one names it —
 * the shape the daemon creates, since it starts an agent inside a login shell.
 *
 * Exactly one is the point. A pane running a second thing is a pane somebody
 * is using, and the park kills the whole pane, so anything ambiguous refuses.
 */
export function resolveAgentPid(
  procs: ProcRow[],
  panePid: number,
  paneCommand: string,
  sessionId: string,
): number | null {
  if (argvSessionId(paneCommand) === sessionId) return panePid;
  // The shell's own children, not its whole tree: the agent's MCP servers and
  // tool shells are the agent's, and counting them refused every pane whose
  // agent had started one (2026-10-01: all six legacy panes the fleet
  // migration picked, and the hibernation pass's argv-session-mismatch skips).
  const under = descendantRows(procs, panePid).filter(
    (p) => p.ppid === panePid,
  );
  if (under.length !== 1) return null;
  return argvSessionId(under[0].command) === sessionId ? under[0].pid : null;
}

export async function inspectHibernationTarget(
  sessionId: string,
  tmux: string,
  conversationId: string,
  registryDir?: string,
): Promise<HibernationTarget | null> {
  if (!validateTmuxTarget(tmux))
    return refuseTarget(sessionId, "bad-tmux-name");
  await ensureSessionFileIndex();
  if (
    !sessionFileIndexReady ||
    sessionFileIndexHome !== (process.env.HOME || "") ||
    codexRolloutIndex?.has(sessionId)
  )
    return refuseTarget(sessionId, "session-index-cold");
  try {
    const service = await ensureSessionProcess();
    if (await service.hasCodexOwnershipRollout(sessionId))
      return refuseTarget(sessionId, "codex-owned");
  } catch {
    return refuseTarget(sessionId, "codex-ownership-unreadable");
  }
  const { stdout } = await tmuxExec(
    ["list-panes", "-s", "-t", `=${tmux}`, "-F", HIBERNATION_PANE_FORMAT],
    { timeout: 3000 },
  );
  if (!tmuxSessionIsSinglePane(stdout))
    return refuseTarget(sessionId, "multi-pane");
  const [
    session,
    pane,
    rawPid,
    name,
    attached,
    stamp,
    conversationStamp,
    dead,
  ] = stdout.trim().split("|");
  if (
    !/^\$\d+$/.test(session) ||
    !/^%\d+$/.test(pane) ||
    name !== tmux ||
    attached !== "0" ||
    dead !== "0"
  )
    return refuseTarget(sessionId, "pane-facts-changed");
  if (stamp && stamp !== sessionId)
    return refuseTarget(sessionId, "stamp-mismatch");
  if (conversationStamp && conversationStamp !== conversationId)
    return refuseTarget(sessionId, "stamp-mismatch");
  const panePid = Number(rawPid);
  if (!Number.isInteger(panePid) || panePid <= 1 || panePid === process.pid)
    return refuseTarget(sessionId, "pane-pid-implausible");
  // The pane's own process is not always the agent. The daemon starts an agent
  // INSIDE a login shell, so tmux's pane_pid is that shell and the agent is its
  // one child: on 2026-09-18 all 69 agent panes on this machine had that shape
  // and none had the agent on top, so reading the pane process alone refused
  // every session as "argv-session-mismatch" and nothing could ever park.
  // Follow one level down, and only when the shell holds exactly one process
  // and that process names this session on its own command line.
  const resolving = await snapshotProcessTableAsync({ timeout: 3000 });
  const paneRow = resolving.find((p) => p.pid === panePid);
  if (!paneRow || paneRow.uid !== process.getuid?.())
    return refuseTarget(sessionId, "process-not-ours");
  const agentPid = resolveAgentPid(
    resolving,
    panePid,
    paneRow.command,
    sessionId,
  );
  if (agentPid === null)
    return refuseTarget(sessionId, "argv-session-mismatch");
  const { stdout: identity } = await _execFileAsync(
    "ps",
    ["-p", String(agentPid), "-o", "lstart=,uid=,command="],
    { timeout: 3000 },
  );
  const match = identity
    .trim()
    .match(/^(\S+\s+\S+\s+\d+\s+\S+\s+\d+)\s+(\d+)\s+(.+)$/);
  if (!match || process.getuid?.() !== Number(match[2]))
    return refuseTarget(sessionId, "process-not-ours");
  const argvId = argvSessionId(match[3]);
  if (argvId !== sessionId)
    return refuseTarget(sessionId, "argv-session-mismatch");
  const processStartSec = Date.parse(match[1]) / 1000;
  if (!Number.isFinite(processStartSec))
    return refuseTarget(sessionId, "process-start-unreadable");
  const claims = await hookClaimsForPid(agentPid, { fresh: true, registryDir });
  if (
    !claims ||
    judgeProcessIdentity({ sessionId, argvId, claims, processStartSec })
      .verdict !== "owned"
  )
    return refuseTarget(sessionId, "process-not-owned");
  const newestClaim = claims.reduce(
    (latest, claim) => Math.max(latest, claim.ts),
    -Infinity,
  );
  if (
    claims.some(
      (c) =>
        c.ts >= processStartSec - 5 &&
        c.sessionId !== sessionId &&
        c.ts === newestClaim,
    )
  )
    return refuseTarget(sessionId, "process-claimed-by-other");
  if (!(await hibernationChildHistoryIsClear(sessionId))) return null; // reason recorded inside
  // Read the table again, after the slow checks above, and make the final
  // judgement on that one: the agent must still be there, still be ours, still
  // name this session, and still be running nothing of its own.
  const procs = await snapshotProcessTableAsync({ timeout: 3000 });
  const root = procs.find((p) => p.pid === agentPid);
  if (
    !root ||
    root.uid !== process.getuid?.() ||
    argvSessionId(root.command) !== sessionId
  )
    return refuseTarget(sessionId, "process-vanished");
  // The common refusal, named here so a dry run can say it. The park judges
  // the whole set it will kill (parkPlanRefusal) once it holds that set.
  if (agentForeignDescendants(procs, agentPid).length > 0)
    return refuseTarget(sessionId, "agent-has-children");
  return {
    session,
    pane,
    pid: panePid,
    agentPid,
    start: match[1],
    stamp,
    conversationStamp,
  };
}

async function hibernationChildHistoryIsClear(
  sessionId: string,
): Promise<boolean> {
  if (subagentActiveAgoMs(sessionId) !== Infinity) {
    refuseTarget(sessionId, "live-subagents");
    return false;
  }
  const file = findReapTranscript(sessionId);
  if (!file || file.agentType !== "claude") {
    refuseTarget(sessionId, "not-a-claude-transcript");
    return false;
  }
  const dir = path.join(path.dirname(file.path), sessionId, "subagents");
  let subagentFiles: string[] = [];
  try {
    subagentFiles = await fs.promises.readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      refuseTarget(sessionId, "subagent-dir-unreadable");
      return false;
    }
  }
  // Read it a window at a time, the way primeOpenTaskScan reads the same file
  // for the same kind of question. Reading it whole instead cost 111 MB of heap
  // on a 55 MB transcript, which is why this gate used to refuse anything over
  // 1 MB rather than answer — and 63% of live transcripts here are over it, so
  // the biggest sessions, the ones worth parking most, could never park.
  const work = new HibernationWorkScan(sessionId);
  const stat = await fs.promises.stat(file.path);
  for (let at = 0; at < stat.size;) {
    const { content, bytesConsumed } = await readIngestWindow(
      file.path,
      at,
      stat.size - at,
      { step: SCAN_CHUNK_BYTES },
    );
    if (!bytesConsumed) {
      refuseTarget(sessionId, "transcript-incomplete");
      return false;
    }
    for (const line of content.split("\n")) {
      if (!line.trim()) continue;
      work.consume(JSON.parse(line));
    }
    at += bytesConsumed;
    await yieldScanBatch();
  }
  // The file must not have moved under the scan: a window read after an append
  // would have covered bytes the earlier windows never saw.
  const after = await fs.promises.stat(file.path);
  if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) {
    refuseTarget(sessionId, "transcript-changed-while-read");
    return false;
  }
  const reason = work.reason();
  if (reason) {
    refuseTarget(sessionId, reason);
    return false;
  }
  // A subagent's transcript is fine to leave behind once the scan saw that
  // agent launched and ended; any other file there is a subagent nothing in
  // this transcript accounts for (a forked skill, a teammate), so it refuses.
  if (!subagentFilesAccounted(subagentFiles, work)) {
    refuseTarget(sessionId, "has-subagent-history");
    return false;
  }
  return true;
}

function hibernationLocalUnchanged(
  cand: HibernationCandidate,
  io: HibernationPassIo,
  reservation: HibernationReservation,
): boolean {
  if (
    reservation.cancelled ||
    hibernationInFlight.get(cand.sessionId) !== reservation
  )
    return false;
  if (
    resumeSessionCache.get(cand.sessionId) !== cand.tmux ||
    !managedHeartbeatSessions.has(cand.sessionId)
  )
    return false;
  if (
    io.promptOpen?.(cand.sessionId) ||
    knownAgentStatus(cand.sessionId) !== cand.status
  )
    return false;
  const cachedConv = io.conversationIds()[cand.sessionId];
  if (cachedConv && cachedConv !== cand.conversationId) return false;
  const fresh = {
    ...cand,
    sharedPane:
      [...resumeSessionCache.values()].filter((tmux) => tmux === cand.tmux)
        .length !== 1,
    subagentActiveAgoMs: io.subagentActiveAgoMs(cand.sessionId),
    resumedAgoMs: io.now() - (lastResumeAt.get(cand.sessionId) ?? -Infinity),
    messagesInFlight: io.deliveryActive(cand.sessionId, cand.conversationId),
  };
  return hibernationBlockReason(fresh) === null;
}

/**
 * Why this session would refuse the park, or null when it would be taken.
 *
 * Every gate the real attempt applies, in the same order, minus the two that
 * cannot run without committing: the in-flight reservation and the boundary
 * re-validation at the kill. Both of those only ever ADD refusals, so a
 * preview over-reports and never under-reports — the safe direction for a
 * number somebody reads before switching the thing on.
 */
async function previewHibernation(
  cand: HibernationCandidate,
  io: HibernationPassIo,
): Promise<string | null> {
  const refusal = await hibernationRefusalReason(cand, io);
  if (refusal) return refusal;
  if (await io.inspectTarget(cand.sessionId, cand.tmux, cand.conversationId!))
    return null;
  return takeTargetRefusal(cand.sessionId) ?? "target-unverified";
}

async function attemptHibernation(
  cand: HibernationCandidate,
  io: HibernationPassIo,
): Promise<string | null> {
  if (
    hibernationInFlight.has(cand.sessionId) ||
    hibernationEvidenceJobs.has(cand.sessionId) ||
    tmuxTargetLocks.has(cand.tmux)
  )
    return "in-flight-messages";
  if (
    hibernationEvidenceJobs.size - abandonedEvidenceJobs.size >=
      HIBERNATE_MAX_PER_PASS ||
    abandonedEvidenceJobs.size >= HIBERNATE_ABANDONED_EVIDENCE_MAX
  )
    return "evidence-busy";
  let release!: () => void;
  let revoke!: () => void;
  const revoked = new Promise<void>((resolve) => {
    revoke = resolve;
  });
  const reservation: HibernationReservation = {
    done: new Promise<void>((resolve) => {
      release = resolve;
    }),
    cancelled: false,
    committing: false,
    cancel: () => {
      reservation.cancelled = true;
      if (!reservation.committing) revoke();
    },
  };
  const lockTargets = [cand.tmux, `=${cand.tmux}`];
  if (lockTargets.some((target) => tmuxTargetLocks.has(target)))
    return "in-flight-messages";
  hibernationInFlight.set(cand.sessionId, reservation);
  for (const target of lockTargets)
    tmuxTargetLocks.set(target, reservation.done);
  const deadline = setTimeout(
    () => reservation.cancel(),
    Math.min(
      io.attemptTimeoutMs ?? HIBERNATION_ATTEMPT_TIMEOUT_MS,
      HIBERNATION_ATTEMPT_TIMEOUT_MS,
    ),
  );
  // Pane and session ids repeat across tmux servers, so every id this attempt
  // reads or targets stays on the server the session lives on (tmuxRoute.ts).
  const work = Promise.resolve()
    .then(() =>
      withTmuxSession(cand.tmux, async () => {
        const refusal = await hibernationRefusalReason(cand, io);
        if (refusal) return refusal;
        if (!hibernationLocalUnchanged(cand, io, reservation))
          return "evidence-changed";
        const target = await io.inspectTarget(
          cand.sessionId,
          cand.tmux,
          cand.conversationId!,
        );
        if (!target)
          return takeTargetRefusal(cand.sessionId) ?? "target-unverified";
        if (!hibernationLocalUnchanged(cand, io, reservation))
          return "evidence-changed";
        for (const alias of [target.session, target.pane]) {
          if (tmuxTargetLocks.has(alias)) return "in-flight-messages";
          tmuxTargetLocks.set(alias, reservation.done);
          lockTargets.push(alias);
        }
        const boundary: HibernationBoundary = {
          target,
          terminal: io.terminal,
          beginCommit: () => {
            if (!hibernationLocalUnchanged(cand, io, reservation)) return false;
            clearTimeout(deadline);
            reservation.committing = true;
            return true;
          },
          unchanged: () => hibernationLocalUnchanged(cand, io, reservation),
          revalidate: async () => {
            if (!hibernationLocalUnchanged(cand, io, reservation)) return false;
            if (await hibernationRefusalReason(cand, io)) return false;
            const attached = await io.tmuxSessions();
            if (attached.get(cand.tmux) !== 0) return false;
            const current = await io.inspectTarget(
              cand.sessionId,
              cand.tmux,
              cand.conversationId!,
            );
            return (
              JSON.stringify(current) === JSON.stringify(target) &&
              hibernationLocalUnchanged(cand, io, reservation)
            );
          },
        };
        if (!(await boundary.revalidate())) return "evidence-changed";
        return (await io.park(
          cand.sessionId,
          cand.tmux,
          cand.conversationId,
          Math.round(cand.awakeIdleMs / 3600000),
          boundary,
        ))
          ? null
          : "teardown-refused";
      }),
    )
    .catch((err) => {
      log(`[HIBERNATE] refused ${cand.sessionId}: ${String(err)}`);
      return memoryParking.parkingEvidenceFailure(err);
    })
    .finally(() => {
      abandonedEvidenceJobs.delete(work);
      if (hibernationEvidenceJobs.get(cand.sessionId) === work)
        hibernationEvidenceJobs.delete(cand.sessionId);
    });
  hibernationEvidenceJobs.set(cand.sessionId, work);
  try {
    return await Promise.race([
      work,
      revoked.then(() => {
        if (hibernationEvidenceJobs.get(cand.sessionId) === work)
          abandonedEvidenceJobs.add(work);
        return "evidence-cancelled";
      }),
    ]);
  } finally {
    clearTimeout(deadline);
    reservation.cancelled = true;
    if (hibernationInFlight.get(cand.sessionId) === reservation)
      hibernationInFlight.delete(cand.sessionId);
    for (const target of lockTargets) {
      if (tmuxTargetLocks.get(target) === reservation.done)
        tmuxTargetLocks.delete(target);
    }
    release();
  }
}

/**
 * Why the park must not stop what `plan` lists, or null when all of it is the
 * pane, the agent and the agent's own processes. Judged on the very plan the
 * park will stop, not a second read of it: under load a tmux read fails and a
 * second plan comes back smaller, missing a side session the first one holds.
 * The agent's side sessions always refuse: the park kills them by name, with
 * whatever runs in them.
 */
export async function parkPlanRefusal(
  plan: Awaited<ReturnType<typeof tmuxSessionReapPlan>> | null,
  target: HibernationTarget,
): Promise<string | null> {
  if (!plan || !plan.complete || !plan.panePids.includes(target.pid))
    return "kill-set-unreadable";
  if (plan.sideSessions.length) return "park-reaches-side-sessions";
  const procs = await snapshotProcessTableAsync({ timeout: 3000 });
  const server = plan.serverPid
    ? {
        pid: plan.serverPid,
        panes: plan.roots.filter((pid) => pid !== plan.serverPid),
      }
    : undefined;
  return parkTargetsBeyondAgent(plan.targets, procs, {
    panePid: target.pid,
    agentPid: target.agentPid,
    server,
  }).length
    ? "park-reaches-beyond-agent"
    : null;
}

async function parkHibernationTerminal(
  sessionId: string,
  tmux: string,
  convId: string | undefined,
  idleHours: number,
  boundary: HibernationBoundary,
  ops: {
    reapPlan?: typeof tmuxSessionReapPlan;
    planRefusal?: typeof parkPlanRefusal;
  } = {},
): Promise<boolean> {
  const { target } = boundary;
  const { stdout: pane } = await boundary.terminal([
    "capture-pane",
    "-p",
    "-J",
    "-t",
    target.pane,
    "-S",
    "-25",
  ]);
  if (classifyLivePaneFor(detectSessionAgentType(sessionId), pane) !== "idle")
    return false;
  // What the session started, read while the pane still roots it: once the
  // pane is gone its tool shells, MCP servers and the tmux sessions its agent
  // opened have no parent left to find them by. Stopped only once parked, and
  // only what a fresh table still shows unchanged.
  const leftovers = await (ops.reapPlan ?? tmuxSessionReapPlan)(tmux).catch(
    () => null,
  );
  const refusal = await (ops.planRefusal ?? parkPlanRefusal)(
    leftovers,
    target,
  ).catch(() => "kill-set-unreadable");
  if (refusal) {
    reaperLog(`HIBERNATE refused ${tmux}: ${refusal}`, false);
    return false;
  }
  if (!(await boundary.revalidate()) || !boundary.unchanged()) return false;
  const checks = [
    `#{==:#{session_id},${target.session}}`,
    `#{==:#{pane_id},${target.pane}}`,
    `#{==:#{pane_pid},${target.pid}}`,
    "#{==:#{session_attached},0}",
    "#{==:#{session_windows},1}",
    "#{==:#{window_panes},1}",
    "#{==:#{pane_dead},0}",
    `#{==:#{@codecast_session_id},${target.stamp}}`,
    `#{==:#{@codecast_conversation_id},${target.conversationStamp}}`,
  ];
  const condition = checks.reduce((a, b) => `#{&&:${a},${b}}`);
  if (!boundary.beginCommit()) return false;
  const expected: HibernationExit = { phase: "committing" };
  expectedHibernationExits.set(sessionId, expected);
  let killed = false;
  try {
    const { stdout } = await boundary.terminal([
      "if-shell",
      "-F",
      "-t",
      target.pane,
      condition,
      `kill-pane -t ${target.pane} ; display-message -p parked`,
      "display-message -p refused",
    ]);
    if (stdout.trim() !== "parked") return false;
    killed = true;
    sessionProcessCache.delete(sessionId);
    expected.phase = "parked";
    delete expected.replayStop;
    const remaining = await boundary
      .terminal(["list-panes", "-a", "-F", "#{pane_id}"])
      .catch((error) => {
        // "no current target" joins the others: killing the last pane can leave a
        // server with no sessions at all, and tmux says so with that phrase
        // instead. All four mean the same thing here — no pane remains, which is
        // exactly what the check below is asking about (ct-49537's descendant
        // kill makes the empty-server case ordinary rather than rare).
        if (
          /no server running on|no sessions|no current target|error connecting to .*\(No such file or directory\)/i.test(
            String(error),
          )
        )
          return { stdout: "" };
        throw error;
      });
    if (remaining.stdout.trim().split("\n").includes(target.pane)) return false;
    if (!boundary.unchanged()) return false;
  } finally {
    if (killed && resumeSessionCache.get(sessionId) === tmux)
      resumeSessionCache.delete(sessionId);
    if (
      expected.phase !== "parked" &&
      expectedHibernationExits.get(sessionId) === expected
    ) {
      expectedHibernationExits.delete(sessionId);
      expected.replayStop?.();
    }
  }
  const stopped = await stopReapPlan(leftovers!, { recheck: true }).catch(
    () => 0,
  );
  await closeReapPlanTmux(leftovers!);
  if (stopped)
    reaperLog(
      `HIBERNATE stopped ${stopped} process(es) ${tmux} left running`,
      false,
    );
  stopCodexPermissionPoller(sessionId);
  resumeSessionCache.delete(sessionId);
  hibernatedSessions.add(sessionId);
  hibernationStampCleared.delete(sessionId);
  lastSentAgentStatus.set(sessionId, "hibernated");
  ensureManagedSessionHeartbeat(sessionId);
  if (convId) queueHibernationStamp(sessionId, convId, Date.now());
  reaperLog(
    `HIBERNATED ${tmux} session=${sessionId.slice(0, 8)} conv=${(convId || "?").slice(0, 12)} idle=${idleHours}h`,
  );
  return true;
}

export const parkHibernationTerminalForTests = parkHibernationTerminal;

const productionHibernationIo: HibernationPassIo = {
  get ownedPilot() {
    return codexOwnedPilot;
  },
  terminal: (args) => tmuxExec(args, { timeout: 3000, killSignal: "SIGKILL" }),
  policy: () => ({
    // The cached config, never readConfig: that is a synchronous file read and
    // this runs on the maintenance tick.
    maxLive: activeConfig?.max_live_sessions ?? DEFAULT_MAX_LIVE_SESSIONS,
    idleMs: activeConfig?.hibernate_idle_ms ?? DEFAULT_HIBERNATE_IDLE_MS,
    maxPerPass: HIBERNATE_MAX_PER_PASS,
    dryRun: activeConfig?.hibernate_dry_run === true,
  }),
  // Its own listing rather than the reaper's rows from the same tick, for one
  // reason: REAP_LIST_FORMAT carries no session_attached, so those rows cannot
  // answer the attached client rule, which is the rule that keeps the pane a
  // human is watching alive. Sharing them would mean changing the reaper's
  // format and its parser, which is safety critical code, to save one async
  // tmux call every five minutes that only runs when the knobs are on.
  tmuxSessions: async () => {
    const attached = new Map<string, number>();
    const { stdout } = await tmuxExec(
      ["list-sessions", "-F", "#{session_name}|#{session_attached}"],
      { timeout: 5000 },
    );
    for (const line of stdout.split("\n")) {
      const [name, count] = line.trim().split("|");
      if (name)
        attached.set(name, count && /^\d+$/.test(count) ? Number(count) : NaN);
    }
    return attached;
  },
  awakeIdleMs: (sessionId) => getSessionAwakeIdleMs(sessionId),
  subagentActiveAgoMs: (sessionId) => subagentActiveAgoMs(sessionId),
  conversationIds: () => readConversationCache(),
  askSidecarMtimeMs: async (sessionId) => {
    try {
      return (
        await fs.promises.stat(path.join(ASK_INPUT_DIR, `${sessionId}.json`))
      ).mtimeMs;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  },
  transcriptLastRealMs: async (sessionId) => {
    const file = findReapTranscript(sessionId);
    if (!file) return null;
    try {
      return transcriptTailLastRealTimestamp(
        await readFileTailAsync(file.path),
      );
    } catch {
      return null;
    }
  },
  lifecycle: async (conversationId, sessionId) =>
    syncServiceRef
      ? await syncServiceRef
          .getConversationLifecycle(conversationId)
          .catch(() => null)
      : null,
  canReapPidTree: async (sessionId) =>
    planSessionTeardown(await acquireSessionProcessOwnership(sessionId))
      .reapPidTree,
  deliveryActive: (sessionId) => resumeInFlight.has(sessionId),
  inspectTarget: inspectHibernationTarget,
  park: (sessionId, tmux, convId, idleHours, boundary) =>
    reapOneTerminal(sessionId, tmux, convId, idleHours, {
      parkAs: "hibernated",
      boundary,
    }),
  now: () => Date.now(),
};

/** Test seam: install a stand-in sync service so a test can read the status
 *  writes a park and a wake produce. Pass null to remove it again. */
export function setSyncServiceForTests(service: SyncService | null): void {
  syncServiceRef = service;
}

/** Test seam: register a live pane the way a resume would, so a test can build
 *  a fleet for the pass to look at. `facts` sets the two things the policy reads
 *  from daemon memory rather than from the io. Pass null to forget the session. */
export function trackSessionPaneForTests(
  sessionId: string,
  tmux: string | null,
  facts: { status?: AgentStatus; resumedAt?: number; parked?: boolean } = {},
): void {
  if (tmux === null) {
    resumeSessionCache.delete(sessionId);
    sessionProcessCache.delete(sessionId);
    managedHeartbeatSessions.delete(sessionId);
    forgetHibernationPark(sessionId);
    lastSentAgentStatus.delete(sessionId);
    lastResumeAt.delete(sessionId);
    return;
  }
  resumeSessionCache.set(sessionId, tmux);
  managedHeartbeatSessions.add(sessionId);
  // `parked` stands in for a park this daemon did, which only a real teardown
  // sets: the pass tests stub io.park, so without it nothing local is marked.
  if (facts.parked) {
    hibernatedSessions.add(sessionId);
    hibernationStampCleared.delete(sessionId);
  }
  if (facts.status) {
    const parking = hibernationInFlight.get(sessionId);
    if (parking && lastSentAgentStatus.get(sessionId) !== facts.status)
      parking.cancel();
    lastSentAgentStatus.set(sessionId, facts.status);
  }
  if (facts.resumedAt !== undefined)
    lastResumeAt.set(sessionId, facts.resumedAt);
}

/** Test seam: what the daemon believes about one session's pane. `beating` is
 *  the load-bearing one — a parked session that stops beating is deleted by the
 *  server's stale-row cron within the hour. */
export function sessionParkStateForTests(sessionId: string): {
  parked: boolean;
  beating: boolean;
  paneTracked: boolean;
  status?: AgentStatus;
} {
  return {
    parked: hibernatedSessions.has(sessionId),
    beating: managedHeartbeatSessions.has(sessionId),
    paneTracked: resumeSessionCache.has(sessionId),
    status: lastSentAgentStatus.get(sessionId),
  };
}

/**
 * Every live session with a pane, described the way the policy reads it.
 *
 * Shared by the pass and by `cast hibernate`, so the two can never disagree
 * about what a session is doing. Returns null when tmux itself is unreachable:
 * no facts, so nothing may be killed.
 */
async function collectHibernationCandidates(
  io: HibernationPassIo,
): Promise<HibernationCandidate[] | null> {
  let attachedByTmux: Map<string, number>;
  try {
    attachedByTmux = await io.tmuxSessions();
  } catch {
    return null;
  }

  // One tmux name held by two session ids is a parent running a subagent inside
  // its own pane. Killing it would take down a session the policy never picked.
  const sessionsPerTmux = new Map<string, number>();
  for (const tmux of resumeSessionCache.values()) {
    sessionsPerTmux.set(tmux, (sessionsPerTmux.get(tmux) ?? 0) + 1);
  }
  const now = io.now();
  const convCache = io.conversationIds();
  const candidates: HibernationCandidate[] = [];
  for (const [sessionId, tmux] of resumeSessionCache) {
    if (
      !managedHeartbeatSessions.has(sessionId) ||
      io.ownedPilot?.ownsThread(sessionId)
    )
      continue;
    const attached = attachedByTmux.get(tmux);
    if (attached === undefined) continue; // no live pane: nothing to park
    const convId = convCache[sessionId];
    candidates.push({
      sessionId,
      tmux,
      conversationId: convId,
      // With source restarts every 30 minutes, the in-memory status alone left
      // every idle session "status-unknown" and no pass could park one
      // (2026-10-09); the reaper reads the same fact.
      status: knownAgentStatus(sessionId),
      awakeIdleMs: io.awakeIdleMs(sessionId),
      statusDwellMs: now - (lastHeartbeatLogged.get(sessionId)?.since ?? now),
      attachedClients: attached,
      sharedPane: (sessionsPerTmux.get(tmux) ?? 1) > 1,
      subagentActiveAgoMs: io.subagentActiveAgoMs(sessionId),
      resumedAgoMs: now - (lastResumeAt.get(sessionId) ?? -Infinity),
      // The same delivery fact the refusal reads again in the instant before
      // the kill: one source, so the pick and the kill cannot disagree.
      messagesInFlight: io.deliveryActive(sessionId, convId),
    });
  }
  return candidates;
}

/**
 * Why this session must keep its pane, or null when it may be parked. The pure
 * rules first (hibernationBlockReason, free), then the gates that cost a stat,
 * a transcript tail, an index lookup or a Convex round trip.
 *
 * One function for both callers on purpose. `cast hibernate` is an explicit
 * human gesture, which excuses the SIZE of the fleet as a reason to park — it
 * never excuses parking a session that is mid-turn, watched by a human, holding
 * a live subagent, or borrowing a parent's process, because those kill work the
 * person asking did not mean to kill.
 */
async function hibernationRefusalReason(
  cand: HibernationCandidate,
  io: HibernationPassIo,
): Promise<string | null> {
  const blocked = hibernationBlockReason(cand);
  if (blocked) return blocked;
  if (io.promptOpen?.(cand.sessionId)) return "pending-question";

  const sidecarMtimeMs = await io.askSidecarMtimeMs(cand.sessionId);
  if (sidecarMtimeMs !== null) {
    const lastRealMs = await io.transcriptLastRealMs(cand.sessionId);
    if (askUserQuestionStillPending(sidecarMtimeMs, lastRealMs))
      return "pending-question";
  }
  if (!cand.conversationId) return "conversation-unknown";
  const lifecycle = await io.lifecycle(cand.conversationId, cand.sessionId);
  if (io.parkingRefusal) {
    const refusal = await io.parkingRefusal(
      cand.conversationId,
      cand.sessionId,
    );
    if (refusal) return refusal;
  }
  if (!lifecycle) return "lifecycle-unknown";
  if (lifecycle.hideStateKnown !== true || lifecycle.source !== "lifecycle")
    return "lifecycle-degraded";
  if (!lifecycle.status || !["active", "completed"].includes(lifecycle.status))
    return "lifecycle-unknown";
  if (
    lifecycle.inboxPinnedAt === undefined ||
    lifecycle.hasPendingMessages === undefined
  )
    return "lifecycle-degraded";
  if (lifecycle.inboxPinnedAt !== null) return "pinned";
  if (lifecycle.hasPendingMessages !== false) return "pending-messages";
  // A borrowed process means the pane belongs to a parent. Killing the tree
  // would kill the parent on the child's behalf.
  if (!(await io.canReapPidTree(cand.sessionId))) return "borrowed-process";
  // The delivery facts came from a snapshot taken before the gates above, and
  // each gate can wait seconds on a stat, a transcript tail and a Convex round
  // trip. A message that started delivering inside that window is already
  // marked delivered, so read the facts again in the instant before the kill.
  if (io.deliveryActive(cand.sessionId, cand.conversationId))
    return "in-flight-messages";
  return null;
}

/**
 * `cast hibernate <session>`: park one named session now.
 *
 * The cap and the idle bar do not apply — a person named this session — but
 * every safety rule does, through the same function the pass uses.
 */
export async function hibernateSessionNow(
  sessionId: string,
  conversationId?: string,
  overrides: Partial<HibernationPassIo> = {},
): Promise<{ result?: string; error?: string }> {
  const io: HibernationPassIo = { ...productionHibernationIo, ...overrides };
  const candidates = await collectHibernationCandidates(io);
  if (candidates === null)
    return { error: "tmux is not answering, so nothing was parked" };
  const cand = candidates.find((c) => c.sessionId === sessionId);
  if (!cand)
    return hibernatedSessions.has(sessionId)
      ? { result: "already_parked" }
      : { result: "skipped_no-live-pane", error: "not parked: no-live-pane" };
  if (
    conversationId &&
    cand.conversationId &&
    conversationId !== cand.conversationId
  ) {
    return {
      result: "skipped_conversation-conflict",
      error: "not parked: conversation-conflict",
    };
  }
  cand.conversationId ??= conversationId;
  const refusal = await attemptHibernation(cand, io);
  return refusal
    ? { result: `skipped_${refusal}`, error: `not parked: ${refusal}` }
    : { result: "hibernated" };
}

// A Claude pane launched before the fleet store holds a credential of its own
// (a setup-token in its env, a profile store, or the keychain login), so it
// cannot follow a fleet switch and runs its own account out: on 2026-09-30
// eight such panes hit a limit on an account the fleet had already left. Each
// one is moved onto the store at a moment that costs it nothing: idle past the
// prompt cache's hour, under every gate hibernation uses, parked and resumed
// at once so it comes back on the store. A few per pass, until none are left.
const FLEET_MIGRATE_IDLE_MS = 60 * 60 * 1000;
const FLEET_MIGRATE_PER_PASS = 3;

async function migrateLegacyPanesToFleet(
  io: HibernationPassIo = productionHibernationIo,
): Promise<number> {
  if (!fleetStoreLaunches() || !hasTmux()) return 0;
  const legacy = new Set(
    liveClaudeSessions()
      .filter((s) => s.account !== FLEET_GATE_ACCOUNT)
      .map((s) => s.id),
  );
  if (legacy.size === 0) return 0;
  const candidates = await collectHibernationCandidates(io);
  if (!candidates) return 0;
  const now = Date.now();
  const refusedRecently = pruneHibernationRefusals(hibernationRetryAt, now);
  const skips: string[] = [];
  const known = new Set(candidates.map((c) => c.tmux));
  for (const id of legacy) if (!known.has(id)) skips.push("no-candidate");
  // "Idle" here is the prompt cache's question: when did the session last
  // write a real message. The reaper's clock answers it (transcriptIdleMs);
  // a quiet CPU does not, and neither does an mtime something else touched.
  const turnAgo = new Map<string, number>();
  for (const c of candidates) {
    if (!legacy.has(c.tmux)) continue;
    const file = findSessionJsonlPath(c.sessionId);
    if (!file) continue;
    const mtimeMs = await fs.promises.stat(file).then(
      (st) => st.mtimeMs,
      () => undefined,
    );
    if (mtimeMs === undefined) continue;
    const tail = await readFileTailAsync(file).catch(() => "");
    turnAgo.set(
      c.sessionId,
      transcriptIdleMs({
        mtimeMs,
        lastRealTimestampMs: transcriptTailLastRealTimestamp(tail),
        now,
      }),
    );
  }
  const eligible = candidates.filter((c) => {
    if (!legacy.has(c.tmux)) return false;
    const ago = turnAgo.get(c.sessionId);
    const reason =
      ago === undefined
        ? "no-transcript"
        : ago < FLEET_MIGRATE_IDLE_MS
          ? "turn-within-1h"
          : refusedRecently.has(c.sessionId)
            ? "refused-recently"
            : hibernationBlockReason(c);
    if (reason) skips.push(reason);
    return !reason;
  });
  const picks = eligible
    .sort((a, b) => turnAgo.get(b.sessionId)! - turnAgo.get(a.sessionId)!)
    .slice(0, FLEET_MIGRATE_PER_PASS);
  reaperLog(
    `fleet migration pass: ${legacy.size} legacy pane(s), picked ${picks.length}, skipped: ${summarizeReapSkips(skips)}`,
    false,
  );
  let moved = 0;
  for (const cand of picks) {
    const refusal = await attemptHibernation(cand, io);
    if (refusal) {
      rememberHibernationRefusal(
        hibernationRetryAt,
        cand.sessionId,
        refusal,
        now,
      );
      reaperLog(
        `fleet migration: ${cand.sessionId.slice(0, 8)} refused: ${refusal}`,
        false,
      );
      continue;
    }
    hibernationRetryAt.delete(cand.sessionId);
    const resumed = await autoResumeSession(
      cand.sessionId,
      readTitleCache(),
      undefined,
      cand.conversationId,
      "claude",
    );
    if (resumed) moved++;
    reaperLog(
      `fleet migration: ${cand.sessionId.slice(0, 8)} ${resumed ? "restarted onto the fleet store" : "parked; it resumes on the store at its next message"}`,
      false,
    );
  }
  if (picks.length)
    log(
      `[CC-FLEET] moved ${moved}/${picks.length} idle legacy pane(s) onto the fleet store; ${legacy.size - moved} legacy left`,
    );
  return moved;
}

const hibernationRetryAt = new Map<string, HibernationRetry>();

// `io` overrides only the parts a test needs; everything else stays real, so
// the end-to-end test runs the actual tmux listing and the actual teardown.
export async function runHibernationPass(
  overrides: Partial<HibernationPassIo> = {},
  memoryOnly = false,
): Promise<number> {
  const io: HibernationPassIo = { ...productionHibernationIo, ...overrides };
  const policy = { ...io.policy() };
  if (memoryOnly) policy.maxLive = policy.idleMs = 0;
  const budget = await heartbeatSupervisor.memoryParkingBudget();
  if (budget && !policy.memory)
    policy.memory = await memoryParking.sampleParkingMemory(
      budget,
      memoryParking.parkingMemoryRoots(sessionProcessCache, io.ownedPilot),
      log,
    );
  if (!memoryParking.underPressure(policy.memory)) delete policy.memory;
  if (policy.memory) {
    io.parkingRefusal ??= memoryParking.interlock(syncServiceRef, getAuthToken);
    io.promptOpen ??= (id) => openPermissionDialogs.has(id);
  }
  // Both knobs off is the shipping default: no tmux call, no log line, nothing.
  if (policy.maxLive <= 0 && policy.idleMs <= 0 && !policy.memory) return 0;
  const ownedParked = policy.memory
    ? await memoryParking.parkOwnedUnderPressure(io.ownedPilot, policy.memory)
    : 0;
  if (!hasTmux()) return ownedParked;
  const candidates = await collectHibernationCandidates(io);
  if (candidates === null) return ownedParked; // tmux unreachable: no facts, so no kills
  if (candidates.length === 0) return ownedParked;

  return (
    ownedParked +
    (await runHibernationSelection(candidates, policy, hibernationRetryAt, {
      now: io.now,
      preview: (cand) => previewHibernation(cand, io),
      attempt: (cand) => attemptHibernation(cand, io),
      report: (message, skips) =>
        reaperLog(`${message}, skipped: ${summarizeReapSkips(skips)}`, false),
    }))
  );
}
// Self-heals a status latch frozen on a lost lifecycle transition by reconciling
// lastSentAgentStatus against the session's JSONL transcript (the universal
// ground truth -- works for tmux-managed and bare-terminal sessions alike). The
// decision is the pure reconciledStatus, which defers on any ambiguity. Claude and
// Codex transcripts are both parsed (each via its own tail classifier); Codex in
// particular has no Stop-hook equivalent and its watcher-driven idle transition
// rides a setTimeout that dies across macOS sleep, so this heartbeat-driven path
// is its only durable latch recovery. Gemini/Cursor formats are not yet classified.
export async function reconcileStatusFromTranscript(
  sessionId: string,
  syncService: SyncService,
  reverse?: Readonly<Record<string, string>>,
): Promise<void> {
  if (isSupersededInPass(sessionId, reverse)) return;
  const stored = lastSentAgentStatus.get(sessionId);

  // permission_blocked recovery. tmux-managed sessions are handled by the PANE
  // (paneReconcileTarget now recovers permission_blocked once the menu is gone) —
  // the transcript MUST defer to it here, because Claude Code buffers an
  // AskUserQuestion's tool_use out of the JSONL until it is answered. So when the
  // agent runs an auto-approved tool (e.g. Bash in bypassPermissions) and THEN
  // asks a question, the transcript tail is the earlier tool's tool_result (a user
  // turn) while the real question is invisible — reading "tail ends in a user turn
  // => answered" would wrongly flip a still-waiting agent to "working" and latch it
  // there (this was the "stuck working" inbox bug). Bare-terminal sessions have no
  // pane, so they keep the transcript recovery as their only signal. Restricted to
  // Claude (Codex permission blocks are recovered by startCodexPermissionPoller's
  // own working transition).
  if (stored === "permission_blocked") {
    if (resumeSessionCache.has(sessionId)) return; // tmux: pane is authoritative
    if (claudeSdkBackend?.conversationForSession(sessionId)) return; // SDK: its host reports the prompt itself
    // staleOk here and below: this reconcile runs for every session every
    // maintenance tick, and most of the fleet has no local transcript — probing
    // each miss would re-create the per-tick walk storm. The next tick retries.
    const file = findSessionFile(sessionId, { staleOk: true });
    if (!file || file.agentType !== "claude") return;
    let lastRole: "user" | "assistant" | null;
    try {
      lastRole = transcriptTailLastRealRole(readFileTailSync(file.path));
    } catch {
      return; // can't read the transcript -> defer, never guess
    }
    const corrected = permissionBlockedRecoveryTarget(stored, lastRole);
    if (!corrected) return;
    const conversationId = readConversationCache()[sessionId];
    if (!conversationId) return;
    log(
      `[STATUS-RECONCILE] ${sessionId.slice(0, 8)} stored=permission_blocked lastRole=${lastRole ?? "none"} -> ${corrected}`,
    );
    sendAgentStatus(syncService, conversationId, sessionId, corrected);
    return;
  }

  // tmux-managed sessions are reconciled from the live pane (the authoritative
  // busy/idle signal) by reconcileStatusFromPane. Skip the transcript verdict
  // for them: a turn cut off mid-tool reads "active" forever, so the transcript
  // would flip a pane-confirmed idle back to "working" every cycle. The
  // transcript path remains the reconcile for bare-terminal sessions, which
  // have no pane. Both kinds get the open task prime below.
  const paneManaged = resumeSessionCache.has(sessionId);
  // Cheap in-memory gate first: skip the file lookup entirely unless the stored
  // status is one we'd ever correct.
  if (
    !paneManaged &&
    !(
      stored === "working" ||
      stored === "thinking" ||
      stored === "idle" ||
      stored === "connected" ||
      stored === "waiting" ||
      stored === "dormant" ||
      stored === "done"
    )
  ) {
    return;
  }
  const file = findSessionFile(sessionId, { staleOk: true });
  if (!file) return;
  // Bring the open task scan up to date off the loop before any verdict. The
  // pane reconcile, the Stop hook and verifiedOpenTasks below all run the
  // synchronous scan, and after a restart that scan covers the whole
  // transcript on the loop unless a prime got there first. The scan is
  // caches its offset, so on an unchanged transcript this is one stat.
  if (file.agentType === "claude")
    await primeOpenTaskScan(file.path, sessionId);
  if (paneManaged) return;
  // The prime yielded. A hook that landed meanwhile already moved the status,
  // and a verdict built on the stored value above would publish over it; the
  // next tick reconciles from fresh inputs. The tail is read after the yield
  // for the same reason.
  if (lastSentAgentStatus.get(sessionId) !== stored) return;
  let turn: TranscriptTurnState;
  try {
    const tail = readFileTailSync(file.path);
    const classifyTail = classifyTranscriptTailFor(file.agentType);
    if (!classifyTail) return; // gemini/cursor formats not classified yet -> defer
    turn = classifyTail(tail);
  } catch {
    return; // can't read the transcript -> defer, never guess
  }
  // Only verify open tasks against live processes when the verdict depends
  // on it: a correction landing on idle (might really be waiting), or a stored
  // waiting (might have drained back to idle / woken to working). The scan
  // behind it is primed above, so it costs only the delta.
  const needsTaskScan =
    file.agentType === "claude" &&
    (stored === "waiting" ||
      stored === "dormant" ||
      reconciledStatus(stored, turn) === "idle");
  const openTasks = needsTaskScan
    ? verifiedOpenTasks(file.path, sessionId)
    : [];
  const hasOpenTasks = openTasks.length > 0;
  // The stamp read is a single small file, paid only when a settle correction
  // is on the table (same gate as the task scan).
  const declared =
    needsTaskScan || reconciledStatus(stored, turn) === "idle"
      ? declaredSettleVerdict(sessionId)
      : null;
  const corrected = reconciledStatusWithTasks(
    stored,
    turn,
    hasOpenTasks,
    declared,
  );
  // A parked "waiting" whose re-verified tasks moved re-publishes them; an
  // unchanged report stays vouched for by the heartbeat.
  if (needsTaskScan)
    pendingOpenTaskReports.set(sessionId, toOpenTaskReports(openTasks));
  const refresh =
    !corrected && needsTaskScan && pendingOpenTasksChanged(sessionId);
  if (!corrected && !refresh) {
    pendingOpenTaskReports.delete(sessionId);
    return;
  }
  // Only now (a correction is warranted) pay the conversation-cache read.
  const conversationId = readConversationCache()[sessionId];
  if (!conversationId) {
    pendingOpenTaskReports.delete(sessionId);
    return;
  }
  if (!corrected) {
    sendAgentStatus(
      syncService,
      conversationId,
      sessionId,
      stored as AgentStatus,
    );
    return;
  }
  log(
    `[STATUS-RECONCILE] ${sessionId.slice(0, 8)} stored=${stored} turn=${turn} -> ${corrected}`,
  );
  sendAgentStatus(syncService, conversationId, sessionId, corrected);
}

async function heartbeatHealthCheck(
  sessionId: string,
  reverse?: Readonly<Record<string, string>>,
): Promise<void> {
  if (swapHeld(sessionId)) return;
  if (isSupersededInPass(sessionId, reverse)) return;
  const tmux = resumeSessionCache.get(sessionId);
  if (!tmux) return;

  if (resumeInFlight.has(sessionId)) return;
  if (expectedHibernationExits.has(sessionId)) return;
  const restartTs = restartingSessionIds.get(sessionId);
  if (restartTs && Date.now() - restartTs < RESTART_GUARD_TTL_MS) return;

  // The only auto-action allowed: if the tmux server no longer lists this
  // session, reconstitute the worker. The kill inside handleDeadSession is a
  // no-op in that case (nothing to kill), and the reconstitution restores the
  // agent the user wants alive.
  try {
    await tmuxExec(["has-session", "-t", tmux], {
      timeout: 3000,
      killSignal: "SIGKILL",
    });
  } catch (error) {
    if (!isTmuxSessionMissingError(error)) {
      log(
        `[HEARTBEAT-HEALTH] Inconclusive tmux probe for ${sessionId.slice(0, 8)}, preserving session: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    log(
      `[HEARTBEAT-HEALTH] tmux session ${tmux} gone for ${sessionId.slice(0, 8)}, triggering reconstitution`,
    );
    await handleDeadSession(sessionId, tmux);
    return;
  }

  if (syncServiceRef) {
    const cache = readConversationCache();
    const convId = cache[sessionId];
    if (convId) {
      const pending = pendingInteractivePrompts.get(sessionId);
      if (pending && Date.now() - pending.timestamp > 90_000) {
        try {
          const { stdout: pane } = await tmuxExec([
            "capture-pane",
            "-p",
            "-J",
            "-t",
            tmux + ":0.0",
            "-S",
            "-50",
          ]);
          if (!parseInteractivePrompt(pane)) {
            pendingInteractivePrompts.delete(sessionId);
            log(
              `[HEARTBEAT-HEALTH] Cleared stale pending prompt for ${sessionId.slice(0, 8)}`,
            );
            // The menu resolved in the terminal without an answer flowing through
            // us (Esc, a local keypress, a dialog superseded by the next render).
            // Retire the scraped card too, or it stays an open question forever.
            const timedOut =
              pending.deniesAt !== undefined && Date.now() >= pending.deniesAt;
            await closeSyntheticPrompt(
              sessionId,
              convId,
              syncServiceRef,
              timedOut ? "Timed out in the terminal" : "Closed in the terminal",
            );
          } else {
            pending.timestamp = Date.now();
          }
        } catch {
          pendingInteractivePrompts.delete(sessionId);
        }
      } else if (!pending) {
        checkForInteractivePrompt(
          tmux + ":0.0",
          sessionId,
          convId,
          syncServiceRef,
          0,
        ).catch(() => {});
      }
    }
  }
}

// ─── Kill-state gate for resurrection ──────────────────────────────────────
// The daemon keeps managed sessions warm and reconstitutes any whose tmux
// vanished, which is right for a crash and wrong for a KILL — a kill tears the
// pane down, the health sweep sees the vanished tmux, and the agent the user
// just retired comes straight back (2026-08-03: five conversations, all
// status=completed with inbox_killed_at stamped, resurrected on every pass).
// The verdict is this pure function; "killed" and "completed" are equivalent
// here, since killSession stamps both and a completed conversation is finished
// either way. A CLOSED conversation (the person's Close, shared
// isClosedSession) is not retired, but it is not to come back on its own
// either; the server reports `closed` only while no message waits for it, so a
// delivery is never held back, and a message or trigger reaching it un-hides it.
// Other dismissals (bulk tidy, a linked child) are not closes and stay
// resumable, as they always were.
export function isConversationRetired(
  lifecycle: ConversationLifecycle | null | undefined,
  opts: { trustStatusFallback: boolean },
): boolean {
  // Unknown lifecycle fails OPEN: a Convex blip must not strand a genuinely
  // crashed live session that the user still wants running.
  if (!lifecycle) return false;
  // The status-only fallback resolves by session id via `.first()` — the OLDEST
  // twin (ct-36973). With twins it can report the wrong row's status in EITHER
  // direction, and a false "completed" here refuses to resume a LIVE session,
  // silently stranding it. So only the caller that can absorb a wrong refusal may
  // act on it: heartbeat reconstitution, where the worst case is a crashed
  // session staying down — the pre-fix status quo, recoverable with Restart.
  // Every other path (delivery, warm pool, resume repair) requires the real
  // conversation-id-resolved query and otherwise proceeds.
  if (!lifecycle.hideStateKnown && !opts.trustStatusFallback) return false;
  return (
    !!lifecycle.inboxKilledAt ||
    !!lifecycle.closed ||
    lifecycle.status === "completed"
  );
}

// Convex side of the gate. Runs only on resurrection paths (rare), never per
// heartbeat, and swallows lookup failures into "not retired" (fail open).
export async function conversationForbidsResurrection(
  conversationId: string,
  sessionId: string,
  context: string,
  opts: { trustStatusFallback: boolean },
  // Injectable so the wired gate — including its fail-open on a throwing lookup —
  // is testable without a live Convex client. Production always uses the default.
  fetchLifecycle: (
    c: string,
    s: string,
  ) => Promise<ConversationLifecycle | null> = (c, sid) =>
    syncServiceRef
      ? syncServiceRef.getConversationLifecycle(c, sid)
      : Promise.resolve(null),
): Promise<boolean> {
  const lifecycle = await fetchLifecycle(conversationId, sessionId).catch(
    () => null,
  );
  if (!isConversationRetired(lifecycle, opts)) return false;
  log(
    `[${context}] not reconstituting ${sessionId.slice(0, 8)} — conversation killed (conv=${conversationId.slice(0, 12)} status=${lifecycle?.status ?? "?"}${lifecycle?.inboxKilledAt ? " killed_at=set" : ""} via=${lifecycle?.source})`,
  );
  return true;
}

async function handleDeadSession(
  sessionId: string,
  tmuxSession: string,
): Promise<void> {
  if (swapHeld(sessionId)) return;
  try {
    await tmuxExec(["kill-session", "-t", tmuxSession]);
  } catch {}
  launchTokenLedger().retirePane(tmuxSession);
  resumeSessionCache.delete(sessionId);
  stopCodexPermissionPoller(sessionId);
  stopManagedSessionHeartbeat(sessionId);
  forgetHibernationPark(sessionId);

  const cache = readConversationCache();
  const conversationId = cache[sessionId];

  // A retired conversation is not a crash. Tracking is already fully torn down
  // above (the same set reapOneTerminal clears), so stamp the tidy "idle" and
  // stop — before the transcript regeneration inside repairAndResumeSession and
  // before the "Session crashed" banner, neither of which belongs on a session
  // the user deliberately killed. autoResumeSession gates on this too (it is the
  // chokepoint for every other resume path); this earlier check is what keeps
  // the crash-recovery side effects from running at all.
  if (
    conversationId &&
    (await conversationForbidsResurrection(
      conversationId,
      sessionId,
      "HEARTBEAT-HEALTH",
      { trustStatusFallback: true },
    ))
  ) {
    if (syncServiceRef)
      await syncServiceRef
        .updateSessionAgentStatus(conversationId, "idle")
        .catch(() => {});
    return;
  }

  // A Workflow-tool agent's pane going away is not a crash either: the agent
  // lives inside its host session, and the only pane it could have had was a
  // standalone copy. Nothing to reconstitute — the regeneration below would
  // rewrite the host's transcript and the resume would be refused anyway.
  const workflowAgentTranscript =
    await workflowAgentTranscriptPathFor(sessionId);
  if (workflowAgentTranscript) {
    log(
      `[HEARTBEAT-HEALTH] not reconstituting ${sessionId.slice(0, 8)} — workflow agent transcript (${workflowAgentTranscript}); the host session owns it`,
    );
    if (conversationId && syncServiceRef)
      await syncServiceRef
        .updateSessionAgentStatus(conversationId, "idle")
        .catch(() => {});
    return;
  }

  // Crash recovery shares the kill_session lifecycle contract: the tmux pane has
  // been torn down, any "injected" messages on Convex were lost with it, and the
  // daemon's local dedup state now references a dead pane. Reset both so the
  // reconstituted session can replay pending work.
  await clearConversationResumeState(conversationId, sessionId);

  // Died mid-turn: the turn claim continues it (turnClaims.ts), with its
  // attempt cap, rather than a restart that lands idle at the prompt and loses
  // the turn. The pane's disappearance is the evidence the pass would
  // otherwise wait 30 minutes for; it still asks the process table.
  if (turnClaims().get(sessionId)) {
    observedDeadPanes.add(sessionId);
    log(
      `[HEARTBEAT-HEALTH] ${sessionId.slice(0, 8)} died mid-turn; its turn claim resumes it`,
    );
    void requestTurnClaimRecovery();
    return;
  }

  if (conversationId && syncServiceRef) {
    await syncServiceRef
      .setSessionError(
        conversationId,
        "Session crashed — reconstituting from database",
      )
      .catch(logConvexFailure);
  }

  const repaired = await repairAndResumeSession(
    sessionId,
    readTitleCache(),
    undefined,
    conversationId,
  );
  if (repaired) {
    log(`[HEARTBEAT-HEALTH] Reconstituted session ${sessionId.slice(0, 8)}`);
    if (conversationId && syncServiceRef) {
      await syncServiceRef
        .setSessionError(conversationId)
        .catch(logConvexFailure);
      await syncServiceRef
        .updateSessionAgentStatus(conversationId, "connected")
        .catch(logConvexFailure);
    }
  } else {
    log(
      `[HEARTBEAT-HEALTH] Reconstitution failed for ${sessionId.slice(0, 8)}`,
    );
    if (conversationId && syncServiceRef) {
      await syncServiceRef
        .setSessionError(
          conversationId,
          "Session crashed and could not be reconstituted",
        )
        .catch(logConvexFailure);
    }
  }
}

export function registerManagedStartedSession(
  conversationId: string,
  sessionId: string,
  tmuxSession: string,
): void {
  // Track the pane immediately, exactly as a resumed/warm-recovered session is. The periodic
  // health sweep (heartbeatHealthCheck) and the pane-authoritative status reconcile both gate
  // on resumeSessionCache membership. A freshly-started session that was never resumed wasn't
  // in it, so a buffered AskUserQuestion parked on such a session went un-scraped — invisible
  // on the web until it was answered (or until a daemon restart warm-recovered the session
  // into the cache, which was the only reason it ever recovered). Set before the syncServiceRef
  // guard: this is local bookkeeping that doesn't depend on the sync client.
  resumeSessionCache.set(sessionId, tmuxSession);
  clearHibernationPark(sessionId, conversationId);
  if (!syncServiceRef) return;
  setTmuxSessionOption(
    tmuxSession,
    "@codecast_conversation_id",
    conversationId,
  ).catch(() => {});
  setTmuxSessionOption(tmuxSession, "@codecast_session_id", sessionId).catch(
    () => {},
  );
  syncServiceRef.markSessionActive(conversationId).catch(logConvexFailure);
  syncServiceRef
    .registerManagedSession(sessionId, process.pid, tmuxSession, conversationId)
    .catch(logConvexFailure);
  ensureManagedSessionHeartbeat(sessionId);
}

// Test/inspection seam: whether a session's pane is tracked (present in resumeSessionCache),
// which is what makes it eligible for the periodic interactive-prompt scrape and the
// pane-authoritative status reconcile.
export function isSessionPaneTracked(sessionId: string): boolean {
  return resumeSessionCache.has(sessionId);
}

function deleteStartedSession(conversationId: string): void {
  const entry = startedSessionTmux.get(conversationId);
  if (entry?.sessionId) {
    stopManagedSessionHeartbeat(entry.sessionId);
  }
  startedSessionTmux.delete(conversationId);
}

export function getInitialManagedSessionId(
  agentType: AgentClientId,
  expectedSessionId?: string,
  appServerThreadId?: string,
): string | undefined {
  if (agentType === "codex") return appServerThreadId || expectedSessionId;
  return expectedSessionId;
}

const STARTED_PANE_FATAL_ERRORS = [
  "cannot be launched inside another",
  "command not found",
  "No such file or directory",
  "ENOENT",
];
const TRUST_PROMPT_RE = /trust this folder|safety check|Is this a project/i;

// The pane text following the LAST place `pattern` matches, or null if it never
// does. The last match, not the first: a TUI that repaints its whole frame
// leaves the earlier ones in the same capture, so a rule about what is painted
// BELOW the composer has to read below the composer that is on screen now, not
// below one that scrolled away. Same reasoning as newestPaintedFrame.
function paneTextAfterLastMatch(text: string, pattern: RegExp): string | null {
  const scan = new RegExp(
    pattern.source,
    pattern.flags.includes("g") ? pattern.flags : pattern.flags + "g",
  );
  let last: RegExpExecArray | null = null;
  for (let m = scan.exec(text); m; m = scan.exec(text)) {
    last = m;
    if (m[0] === "") scan.lastIndex++;
  }
  return last === null ? null : text.slice(last.index + last[0].length);
}

// Pure classification of one pane capture. Only output below the echoed launch
// command is scanned for launch errors (see paneContentAfterLaunchEcho). The
// workspace trust prompt paints a ❯ of its own, so it wins over the prompt
// pattern: a pane showing it is "trust", never "ready".
//
// `readiness` and `modes` come from the client's registry entry and from tmux's
// per-pane format variables (see probeStartedPane). A client with no readiness
// entry is judged by the prompt pattern alone, exactly as before. Both are
// optional so the many callers that only ask "does this frame read ready" — the
// unit suites, the doctor fixtures — keep working unchanged.
export function classifyStartedPane(
  paneContent: string,
  promptPattern: RegExp,
  readiness?: AgentPaneReadiness,
  modes?: PaneTerminalModes,
): StartedPaneState {
  const agentPane = paneContentAfterLaunchEcho(paneContent);
  if (STARTED_PANE_FATAL_ERRORS.some((e) => agentPane.includes(e)))
    return "fatal";
  // TRUST_PROMPT_RE knows claude's wording only. Codex asks the same question
  // with a numbered menu, and its trust screen paints no prompt glyph, so
  // without the shared codex rule the pane read "booting" for the whole
  // discovery budget and the session never bound (ct-49749). Same rule the
  // injection classifier uses, so the two paths cannot drift apart — and read
  // over the same live region, because codex scrolls the answered dialog into
  // scrollback instead of clearing it: matched over the whole capture the
  // verdict stays "trust" after the corrective ran, and every 2s poll presses
  // Enter again at a composer that is already up.
  if (
    TRUST_PROMPT_RE.test(paneContent) ||
    isCodexTrustDialog(extractTmuxLiveRegion(paneContent)) ||
    isGrokTrustDialog(paneContent)
  )
    return "trust";

  const belowPrompt = paneTextAfterLastMatch(agentPane, promptPattern);
  if (belowPrompt === null) return "booting";
  if (!readiness) return "ready";

  // A required mode the caller could not read is not a satisfied one: keep
  // polling rather than guess. The poll is bounded by its caller's budget.
  const wanted = readiness.modes;
  if (wanted) {
    if (!modes) return "booting";
    if (
      wanted.alternateScreen !== undefined &&
      modes.alternateScreen !== wanted.alternateScreen
    )
      return "booting";
    if (
      wanted.cursorVisible !== undefined &&
      modes.cursorVisible !== wanted.cursorVisible
    )
      return "booting";
  }
  if (
    readiness.frameCompleteAfter &&
    !readiness.frameCompleteAfter.test(belowPrompt)
  )
    return "booting";
  return "ready";
}

// Captures and classifies a started pane. Accepts the trust prompt when it is
// showing ("Yes, I trust" is preselected; Enter accepts) and reports "trust" so
// the caller keeps polling. A failed capture is "booting" while the tmux
// session exists and "gone" once it does not.
async function probeStartedPane(
  entry: StartedSessionInfo,
  inspectPane?: (pane: string) => void,
): Promise<{ state: StartedPaneState; pane: string }> {
  let paneContent: string;
  const captureLines =
    entry.agentType === "grok" ? GROK_TRUST_PANE_CAPTURE_LINES : 20;
  try {
    ({ stdout: paneContent } = await tmuxExec([
      "capture-pane",
      "-p",
      "-J",
      "-t",
      entry.tmuxSession,
      "-S",
      `-${captureLines}`,
    ]));
  } catch {
    const alive = await tmuxExec(["has-session", "-t", entry.tmuxSession]).then(
      () => true,
      () => false,
    );
    return { state: alive ? "booting" : "gone", pane: "" };
  }
  const { promptReadyPattern, paneReadiness } = localAgentClient(
    entry.agentType,
  );
  // The two terminal modes tmux renders as formats, read only when a client's
  // rule asks for one. They are facts the client told the terminal, which is why
  // they can say things a screen scrape cannot: grok is on the alternate screen
  // 1.5s before its ❯ paints, and opencode shows the cursor again exactly when
  // its composer goes live. An unreadable pane leaves them undefined and
  // classifyStartedPane keeps polling.
  let modes: PaneTerminalModes | undefined;
  if (paneReadiness?.modes) {
    try {
      const { stdout } = await tmuxExec([
        "display-message",
        "-p",
        "-t",
        entry.tmuxSession,
        "-F",
        "#{alternate_on},#{cursor_flag}",
      ]);
      const [alternate, cursor] = stdout.trim().split(",");
      modes = {
        alternateScreen: alternate === "1",
        cursorVisible: cursor === "1",
      };
    } catch {}
  }
  const state = heldFatal(
    fatalPaneSince,
    entry.tmuxSession,
    classifyStartedPane(paneContent, promptReadyPattern, paneReadiness, modes),
    Date.now(),
  );
  if (state === "trust") {
    // Same dialog, same hazard as the resume path: "No, exit" is the default
    // highlight, so a bare Enter here quit the agent it had just started.
    // Grok has no highlight at all — acceptTrustPrompt sends `y`.
    log(
      `Started session ${entry.tmuxSession} showing trust prompt, selecting the affirmative option`,
    );
    await acceptTrustPrompt(entry.tmuxSession).catch(() => false);
    return { state, pane: paneContentAfterLaunchEcho(paneContent) };
  }
  // A blank frame is the boot clear, which the classifier already reads as
  // booting; there is nothing on it to inspect.
  if (paneContent.trim()) inspectPane?.(paneContent);
  return { state, pane: paneContentAfterLaunchEcho(paneContent) };
}

// Discovery polls every 2s; 60 polls = 120s, the same budget as
// MAX_RESUME_READINESS_POLL_MS, so a boot under load (seven launches in one
// second has been observed) still binds.
const DISCOVERY_POLL_ATTEMPTS = 60;
const DISCOVERY_POLL_INTERVAL_MS = 2000;

/** How long an unlinked start record counts as a boot in progress: the budget
 * discovery polls the pane for. After it nothing is still trying to link. */
export const STARTED_SESSION_BOOT_WINDOW_MS =
  DISCOVERY_POLL_ATTEMPTS * DISCOVERY_POLL_INTERVAL_MS;

/** What resume_session does about a conversation's start record. */
export function startedSessionGuard(
  entry: { startedAt: number } | undefined,
  linked: boolean,
  now: number = Date.now(),
): "proceed" | "skip_booting" | "replace_stale" {
  if (!entry || linked) return "proceed";
  return now - entry.startedAt < STARTED_SESSION_BOOT_WINDOW_MS
    ? "skip_booting"
    : "replace_stale";
}

async function discoverAndLinkSession(
  conversationId: string,
  tmuxSession: string,
  cwd: string,
): Promise<void> {
  const claudeProjectsDir = path.join(
    process.env.HOME || "",
    ".claude",
    "projects",
  );
  const projectDirName = claudeProjectDirName(cwd);
  const projectDir = path.join(claudeProjectsDir, projectDirName);

  const existingFiles = new Set<string>();
  for (const f of await fs.promises
    .readdir(projectDir)
    .catch(() => [] as string[])) {
    if (UUID_JSONL_RE.test(f)) existingFiles.add(f);
  }
  // The session this pane replaces. A restart that found nothing to resume
  // starts a blank pane while the cache still maps the dead session to the
  // conversation; that mapping is what this link supersedes, not a rival.
  const replacedSessionId = buildReverseConversationCache(
    readConversationCache(),
  )[conversationId];

  const link = async (linkedSessionId: string, how: string): Promise<void> => {
    const startedEntry = startedSessionTmux.get(conversationId);
    const cache = readConversationCache();
    const current = buildReverseConversationCache(cache)[conversationId];
    if (
      current &&
      current !== replacedSessionId &&
      current !== linkedSessionId
    ) {
      log(
        `[DISCOVER] Conversation ${conversationId.slice(0, 12)} already linked to ${current.slice(0, 8)} by another writer`,
      );
      deleteStartedSession(conversationId);
      return;
    }
    if (replacedSessionId && replacedSessionId !== linkedSessionId)
      stopManagedSessionHeartbeat(replacedSessionId);
    await bindSessionToConversation(conversationId, linkedSessionId, cwd);
    if (syncServiceRef) {
      registerManagedStartedSession(
        conversationId,
        linkedSessionId,
        tmuxSession,
      );
      if (
        startedEntry?.sessionId &&
        startedEntry.sessionId !== linkedSessionId
      ) {
        stopManagedSessionHeartbeat(startedEntry.sessionId);
      }
    }
    deleteStartedSession(conversationId);
    log(
      `[DISCOVER] Linked session ${linkedSessionId.slice(0, 8)} to conversation ${conversationId.slice(0, 12)} via ${how}`,
    );
  };

  for (let attempt = 0; attempt < DISCOVERY_POLL_ATTEMPTS; attempt++) {
    await new Promise((resolve) =>
      setTimeout(resolve, DISCOVERY_POLL_INTERVAL_MS),
    );
    const entry = startedSessionTmux.get(conversationId);
    if (!entry) {
      log(
        `[DISCOVER] Conversation ${conversationId.slice(0, 12)} already linked by watcher, stopping discovery`,
      );
      return;
    }
    // An assigned `--session-id` needs no file to discover: the pane at its
    // input prompt IS the session. Claude writes <uuid>.jsonl only on the first
    // turn, so a new session nobody has typed into has no transcript to find;
    // waiting on the file left every such session unbound after the timeout
    // (its card never left the unstarted state) while the agent sat ready.
    if (entry.sessionId) {
      const probe = await probeStartedPane(entry);
      if (probe.state === "ready") {
        await link(entry.sessionId, "prompt readiness");
        return;
      }
      if (probe.state === "fatal" || probe.state === "gone") {
        log(
          `[DISCOVER] Started session ${entry.tmuxSession} is ${probe.state}, stopping discovery for ${conversationId.slice(0, 12)}${probe.pane ? `: ${probe.pane.slice(0, 200)}` : ""}`,
        );
        return;
      }
    }
    const names = await fs.promises.readdir(projectDir).catch(() => null);
    if (!names) continue;
    const candidates: string[] = [];
    for (const f of names) {
      const m = f.match(UUID_JSONL_RE);
      if (!m || existingFiles.has(f)) continue;
      const sessionId = m[1];
      const cache = readConversationCache();
      if (cache[sessionId]) continue;
      candidates.push(sessionId);
    }
    if (candidates.length === 0) continue;
    // Verify which candidate belongs to this tmux session's process
    let linkedSessionId: string | null = null;
    let foundInOtherTmux = false;
    for (const sessionId of candidates) {
      try {
        const proc = await findSessionProcess(sessionId, "claude");
        if (proc) {
          const tmuxPane = await findTmuxPaneForTty(proc.tty);
          if (tmuxPane && tmuxPane.split(":")[0] === tmuxSession) {
            linkedSessionId = sessionId;
            break;
          } else {
            // Process located but not in our tmux — either a different tmux or
            // no tmux at all (a bare terminal/iTerm session). A web-started
            // session always runs inside its own tmux, so this candidate is
            // not ours regardless. Block the single-candidate fallback below.
            foundInOtherTmux = true;
            log(
              `[DISCOVER] Candidate ${sessionId.slice(0, 8)} is in ${tmuxPane ? `tmux ${tmuxPane.split(":")[0]}` : "no tmux"}, not ${tmuxSession} — skipping`,
            );
          }
        }
      } catch {}
    }
    // Fall back to single candidate only if process wasn't found at all —
    // if it was found in a different tmux session, it belongs to another conversation
    if (!linkedSessionId && candidates.length === 1 && !foundInOtherTmux) {
      linkedSessionId = candidates[0];
    }
    if (linkedSessionId) {
      await link(linkedSessionId, "JSONL discovery");
      return;
    }
  }
  log(
    `[DISCOVER] Timed out discovering session for conversation ${conversationId.slice(0, 12)} in tmux ${tmuxSession} (cwd ${cwd}): the pane stays unlinked until a message reaches it`,
    "warn",
  );
}

// A daemon restart reloads startedSessionTmux from disk but not the discovery
// polls that were running against those panes. Every persisted pane whose
// conversation is still unlinked gets its discovery restarted, so a restart
// during a boot never leaves a ready agent with an unbound card.
function resumeStartedSessionDiscovery(): void {
  const reverse = buildReverseConversationCache(readConversationCache());
  for (const [conversationId, entry] of startedSessionTmux) {
    if (!entry.sessionId || reverse[conversationId]) continue;
    log(
      `[DISCOVER] Resuming discovery for ${conversationId.slice(0, 12)} in ${entry.tmuxSession} after restart`,
    );
    discoverAndLinkSession(
      conversationId,
      entry.tmuxSession,
      entry.projectPath,
    ).catch((err) => {
      log(
        `Session discovery failed for ${conversationId.slice(0, 12)}: ${err}`,
      );
    });
  }
}

// The resume tmux name is built in resumeCommand.ts (resumeTmuxName /
// resumeShortId), where `cast restart --tmux` can match what this daemon
// builds. Re-exported here for the callers and tests that already import it
// from the daemon.
export { resumeShortId };

function remapConversationSession(
  oldSessionId: string,
  newSessionId: string,
  conversationId: string,
  conversationCache?: ConversationCache,
): void {
  const cache = conversationCache || readConversationCache();
  // Keep the old id as an alias to the same conversation. Transcript copies
  // under the old id survive the remap (a reconstituted agent-* JSONL, the
  // workflow's own subagents/workflows file) and the watcher rediscovers them;
  // an unmapped id gets minted as a fresh conversation with no parent link.
  // Aliased, they re-bind here and the server dedups messages by uuid. Reverse
  // lookups still route to newSessionId — see preferLiveSessionId.
  cache[oldSessionId] = conversationId;
  cache[newSessionId] = conversationId;
  saveConversationCache(cache);
  if (conversationCacheRef) {
    conversationCacheRef[oldSessionId] = conversationId;
    conversationCacheRef[newSessionId] = conversationId;
  }
  resumeSessionCache.delete(oldSessionId);
  stopManagedSessionHeartbeat(oldSessionId);
  stopCodexPermissionPoller(oldSessionId);
  resumeFatalReasons.delete(oldSessionId);
}

// A session that came back under a new uuid (a rebuilt transcript, a
// non-UUID copy, a fresh materialization) is the same conversation: map the
// new id locally AND repoint conversations.session_id at it. Doing only the
// local half keeps message sync healthy while every session-bound `cast`
// write from the agent fails "Session not found" (Agent Quality lead, Nov 3
// 2026), so every rebuild site goes through this one call.
function rebindConversationSession(
  oldSessionId: string,
  newSessionId: string,
  conversationId: string,
  projectPath?: string,
  conversationCache?: ConversationCache,
): void {
  remapConversationSession(
    oldSessionId,
    newSessionId,
    conversationId,
    conversationCache,
  );
  void pushSessionIdBinding(conversationId, newSessionId, projectPath);
}

const PLAN_MODE_CACHE_FILE = path.join(CONFIG_DIR, "plan-mode-cache.json");

function loadPlanModeCache(): void {
  try {
    if (!fs.existsSync(PLAN_MODE_CACHE_FILE)) return;
    const data = JSON.parse(fs.readFileSync(PLAN_MODE_CACHE_FILE, "utf-8"));
    if (data.synced) for (const s of data.synced) planModeSynced.add(s);
    if (data.plans)
      for (const [k, v] of Object.entries(data.plans))
        planModePlanMap.set(k, v as string);
    if (data.tasks) {
      for (const [sessionId, taskObj] of Object.entries(data.tasks)) {
        const map = new Map<string, string>();
        for (const [localId, shortId] of Object.entries(
          taskObj as Record<string, string>,
        )) {
          map.set(localId, shortId);
        }
        planModeTaskMap.set(sessionId, map);
      }
    }
  } catch {}
}

function savePlanModeCache(): void {
  try {
    const tasks: Record<string, Record<string, string>> = {};
    for (const [sessionId, map] of planModeTaskMap) {
      tasks[sessionId] = Object.fromEntries(map);
    }
    fs.writeFileSync(
      PLAN_MODE_CACHE_FILE,
      JSON.stringify({
        synced: [...planModeSynced],
        plans: Object.fromEntries(planModePlanMap),
        tasks,
      }),
      { mode: 0o600 },
    );
  } catch {}
}

loadPlanModeCache();
const deadClaims = new Map<string, unknown>();

function registryRegistrationFor(sessionId: string): unknown {
  return sessionProcessService().registryRegistrationFor(sessionId);
}

function dropSupersededProcessCacheEntry(sessionId: string): boolean {
  if (!sessionProcessCache.has(sessionId)) return false;
  return sessionProcessService().dropSupersededProcessCacheEntry(sessionId);
}

export function cacheSessionProcess(
  sessionId: string,
  info: ClaudeSessionInfo,
  tmuxTarget?: string,
): void {
  sessionProcessService().cacheSessionProcess(sessionId, info, tmuxTarget);
}

export async function getCachedSessionProcess(
  sessionId: string,
): Promise<ClaudeSessionInfo | null> {
  return (await ensureSessionProcess()).getCachedSessionProcess(sessionId);
}

async function validateProcessCache(): Promise<void> {
  await (await ensureSessionProcess()).validateCache();
}

const latestSessionResources = new Map<string, SessionResources>();
const RESOURCE_MONITOR_INTERVAL_MS = 30_000;

// The load governor (loadGovernor.ts). The server names this machine's
// unattended sessions with each accepted resource report; the governor picks
// which of them to confine to background priority from their last measured CPU.
// Seeded from the last daemon's state file, so a restart under load throttles
// at once instead of waiting a report cycle for the server's answer.
let unattendedHere: string[] = (() => {
  const last = readGovernorState();
  return last && Date.now() - last.at < 10 * 60_000 ? last.unattended : [];
})();

async function applyGovernorBackground(): Promise<void> {
  await setGovernorBackground(governor.confined);
}

async function governorTick(): Promise<void> {
  const confinedBefore = governor.confined.length;
  // A session a message is going into is not a candidate: it is out of the cage until its hold lapses.
  const candidates = unattendedHere.filter((id) => !isDeliveryHeld(id));
  const { before, after } = sampleLoad(
    candidates.map((id) => ({
      id,
      cpu: latestSessionResources.get(id)?.cpu ?? 0,
    })),
  );
  writeGovernorState(unattendedHere);
  const confined = governor.confined.length;
  if (before === after && confined === confinedBefore) return;
  log(
    `[GOVERNOR] ${before} -> ${describeLoad()}; ${confined} of ${unattendedHere.length} unattended sessions at background priority${after === "over" ? ", starts held" : ""}`,
  );
  await applyGovernorBackground();
  // A fresh process list, so the change reaches agents started since the last tick.
  if (confined > confinedBefore) await collectResourceSnapshot();
}

// Sleep-aware idle accounting. We accumulate idle time per session only across
// ticks where the machine was awake, so a closed-lid gap never makes a frozen
// session look "idle for hours" the moment it wakes. A session's counter resets
// to 0 on a working status; see nextAwakeIdleMs for why CPU alone only pauses it.
// The counters are written to disk after each tick and read back on the first
// tick of the next daemon, so a restart does not start every session at zero.
const sessionAwakeIdleMs = new AwakeIdleClock();
const AWAKE_IDLE_SNAPSHOT_FILE = path.join(CONFIG_DIR, "awake-idle.json");
// Last metrics actually pushed per session, so shouldReportMetrics can skip
// re-reporting idle, unchanged sessions every tick (see resourceMonitor.ts).
const lastReportedMetrics = new Map<string, ReportedMetrics>();
let lastResourceTickAt = 0;
// A gap larger than this between resource ticks means the daemon was suspended
// (sleep) or stalled — either way that interval is not real awake-idle time.
const RESOURCE_TICK_SLEEP_GAP_MS = RESOURCE_MONITOR_INTERVAL_MS * 2.5;

// Each session's transcript size, the activity fact the awake-idle snapshot
// records and the restore compares (restorableAwakeIdle). A session without a
// transcript of its own (none indexed, or opencode's shared database) reports
// undefined, which both sides read as "unknown". Stats run in parallel and off
// the tick; one missing file is one undefined, not a failed snapshot.
async function transcriptSizes(
  sessionIds: string[],
): Promise<Map<string, number | undefined>> {
  const out = new Map<string, number | undefined>();
  await Promise.all(
    sessionIds.map(async (sessionId) => {
      const file = findSessionFile(sessionId, { staleOk: true });
      if (!file || file.agentType === "opencode") {
        out.set(sessionId, undefined);
        return;
      }
      try {
        out.set(sessionId, (await fs.promises.stat(file.path)).size);
      } catch {
        out.set(sessionId, undefined);
      }
    }),
  );
  return out;
}

export function getSessionAwakeIdleMs(sessionId: string): number {
  return sessionAwakeIdleMs.get(sessionId);
}

let resourceCollectionInFlight = false;

async function collectResourceSnapshot(): Promise<void> {
  if (
    resourceCollectionInFlight ||
    !["darwin", "linux"].includes(process.platform)
  )
    return;
  resourceCollectionInFlight = true;
  try {
    await collectResourceSnapshotNow();
  } finally {
    resourceCollectionInFlight = false;
  }
}

let processCaptureFailing = false;
async function collectResourceSnapshotNow(): Promise<void> {
  await ensureTmuxCarriesSessionIds();

  // Sessions whose cached pid is borrowed rather than owned (a Codex subagent
  // thread shares its parent's process): they must not be credited with a subtree
  // that isn't theirs, or the parent's usage lands in the fleet total once per
  // child. Fails OPEN — an undecided session keeps reporting, since the cost is a
  // transiently double-counted tree rather than a lost liveness signal.
  const sharedPidSessions = await classifySharedPidSessions([
    ...sessionProcessCache.keys(),
  ]);
  // Read after the await: the cache moves while the classification runs.
  const sessionPids = new Map<string, number>();
  for (const [sessionId, info] of sessionProcessCache)
    sessionPids.set(sessionId, info.pid);

  try {
    const collectionStartedAt = Date.now();
    const processSnapshot = await captureProcessSnapshot().catch((err) => {
      // Logged once per outage: a lost process list blanks the Resources page's usage and moves.
      if (!processCaptureFailing)
        log(
          `[RESOURCES] Process details unavailable after ${Date.now() - collectionStartedAt}ms: ${String(err)}`,
        );
      processCaptureFailing = true;
      return undefined;
    });
    if (processSnapshot && processCaptureFailing) {
      processCaptureFailing = false;
      log(
        `[RESOURCES] Process details back after ${Date.now() - collectionStartedAt}ms`,
      );
    }
    const machine = await collectMachineResources(
      deviceId(),
      processSnapshot,
      sessionPids,
    );
    machine.collectionDurationMs = Date.now() - collectionStartedAt;
    machine.sample.governor = governor.level;
    heartbeatSupervisor.observeHostMemory(brakeSampleOf(machine.sample));
    const machineReport = syncServiceRef
      ? syncServiceRef
          .reportMachineResources(machine)
          .then(async (r) => {
            if (r?.unattended_sessions) {
              unattendedHere = r.unattended_sessions;
              await applyGovernorBackground();
            }
            if (r?.background_sessions)
              await setBackgroundSessions(r.background_sessions);
          })
          .catch((err) =>
            log(`[RESOURCES] Machine report failed: ${String(err)}`, "debug"),
          )
      : Promise.resolve();
    if (!processSnapshot) {
      await machineReport;
      return;
    }
    const agentPids = new Set(sessionPids.values());
    processLineage.observe(
      processSnapshot,
      (p) => agentPids.has(p.pid) || isAgentCommand(p.command ?? ""),
    );
    processLineage
      .save(PROCESS_LINEAGE_FILE)
      .catch((err) =>
        log(`[RESOURCES] process lineage not saved: ${String(err)}`, "debug"),
      );
    const resources = await collectSessionResources(
      sessionPids,
      sharedPidSessions,
      processSnapshot,
    );
    latestSessionResources.clear();
    for (const [sessionId, r] of resources) {
      latestSessionResources.set(sessionId, r);
    }

    // Advance per-session awake-idle counters. Skip the very first tick, wake
    // grace, and any oversized gap (sleep/stall) so suspended time is excluded.
    const now = Date.now();
    const elapsed = lastResourceTickAt > 0 ? now - lastResourceTickAt : 0;
    const sleepSkip =
      lastResourceTickAt === 0 ||
      isInWakeGrace() ||
      elapsed > RESOURCE_TICK_SLEEP_GAP_MS;
    if (lastResourceTickAt === 0) {
      // Restore BEFORE the loop below stores anything: the first tick writes a
      // live counter for every session it collects, and a live value outranks
      // a restored one, so a restore that lands after this loop is discarded
      // for the whole collected fleet (102 of 102 on 2026-09-19 20:09Z; ct-52784).
      // The read is awaited, not synchronous, so the loop budget guard is
      // satisfied and the event loop stays free while it runs.
      try {
        const snapshot = decodeAwakeIdleSnapshot(
          await fs.promises.readFile(AWAKE_IDLE_SNAPSHOT_FILE, "utf-8"),
          now,
        );
        if (snapshot)
          sessionAwakeIdleMs.restore(
            restorableAwakeIdle(
              snapshot,
              await transcriptSizes([...snapshot.idle.keys()]),
            ),
            now,
          );
      } catch {
        /* no snapshot yet, or unreadable: start from zero */
      }
    }
    lastResourceTickAt = now;

    for (const [sessionId, r] of resources) {
      sessionAwakeIdleMs.set(
        sessionId,
        nextAwakeIdleMs({
          prevIdleMs: sessionAwakeIdleMs.previous(sessionId, now),
          cpu: r.cpu,
          status: lastSentAgentStatus.get(sessionId),
          elapsedMs: elapsed,
          sleepSkip,
          // Never accrue idle time on a cpu=0 we zeroed ourselves — see
          // nextAwakeIdleMs. Before the dedupe a borrower inherited the parent's
          // real CPU, so a busy parent kept resetting this; now nothing would, and
          // the row would drift into the Sessions page's bulk-kill bucket.
          sharesRootPid: r.sharesRootPid,
        }),
      );
    }
    // Drop counters for sessions whose process tree is gone (no longer collected).
    sessionAwakeIdleMs.prune(new Set(resources.keys()), now);
    try {
      atomicWriteFile(
        AWAKE_IDLE_SNAPSHOT_FILE,
        sessionAwakeIdleMs.encode(
          now,
          await transcriptSizes(sessionAwakeIdleMs.sessionIds(now)),
        ),
        { mode: 0o644 },
      );
    } catch {}
    for (const sessionId of lastReportedMetrics.keys()) {
      if (!resources.has(sessionId)) lastReportedMetrics.delete(sessionId);
    }

    // Push metrics for every live session here (not only resume-managed ones),
    // so the Sessions page sees fresh metrics — and thus liveness — for anything
    // with a real process tree, including sessions reporting a "stopped" status.
    //
    // Bounded concurrency: firing one mutation per session at once (a burst of N
    // simultaneous POSTs for N live sessions, every tick) saturates the daemon's
    // outbound connection pool and file descriptors, starving the message-sync
    // mutations of sockets so they hang to their 60s timeout while the backend is
    // actually idle. A small worker pool caps in-flight metric requests so syncs
    // always have headroom.
    //
    // The pool runs beside the tick, never inside it: under load these writes
    // took most of a minute, and the tick's in-flight guard then held back the
    // next machine report with them. A machine report older than
    // RESOURCE_STALE_MS refuses every resource offload, which is the move an
    // overloaded laptop needs (2026-11-08: ticks every 86s median, 22 of 50
    // gaps over two minutes at load 600). A tick that finds the last pool still
    // running skips its own; the next one reports the newer values.
    if (syncServiceRef && !sessionMetricsInFlight) {
      sessionMetricsInFlight = true;
      void pushSessionMetrics(syncServiceRef, resources, now)
        .catch((err) =>
          log(`[RESOURCES] metrics push failed: ${String(err)}`, "debug"),
        )
        .finally(() => {
          sessionMetricsInFlight = false;
        });
    }

    await machineReport;
  } catch (err) {
    log(
      `[RESOURCES] Collection failed: ${err instanceof Error ? err.message : String(err)}`,
      "warn",
    );
  }
}

let sessionMetricsInFlight = false;
async function pushSessionMetrics(
  sync: SyncService,
  resources: Map<string, SessionResources>,
  now: number,
): Promise<void> {
  let metricsReported = 0;
  let metricsSkipped = 0;
  await runBounded(
    [...resources.entries()],
    4,
    async ([sessionId, r]) => {
      const agentPid = sessionProcessCache.get(sessionId)?.pid;
      const status = lastSentAgentStatus.get(sessionId);
      // Skip flat, idle, recently-reported sessions: this is what keeps the
      // per-tick write burst proportional to ACTIVE sessions rather than the
      // whole fleet, leaving socket headroom for message sync.
      // Hold the previously reported start across ps's one-second
      // resolution, so only a real restart changes the value we send.
      const agentStartedAt = stableAgentStartedAt(
        r.agentStartedAt,
        lastReportedMetrics.get(sessionId)?.agentStartedAt,
      );
      if (
        !shouldReportMetrics({
          cur: {
            cpu: r.cpu,
            memory: r.memory,
            pidCount: r.pidCount,
            agentPid,
            agentStartedAt,
          },
          prev: lastReportedMetrics.get(sessionId),
          status,
          now,
        })
      ) {
        metricsSkipped++;
        return;
      }
      metricsReported++;
      lastReportedMetrics.set(sessionId, {
        cpu: r.cpu,
        memory: r.memory,
        pidCount: r.pidCount,
        agentPid,
        agentStartedAt,
        at: now,
      });
      await sync
        .reportSessionMetrics(
          sessionId,
          r.cpu,
          r.memory,
          r.pidCount,
          agentPid,
          sessionAwakeIdleMs.get(sessionId),
          agentStartedAt,
        )
        .catch(() => {});
    },
    "Metrics worker",
  );
  if (resources.size > 0) {
    log(
      `[RESOURCES] metrics reported=${metricsReported} skipped=${metricsSkipped} (${resources.size} sessions)`,
    );
    log(`[RESOURCES] ${formatResourcesLog(resources)}`, "debug");
  }
}

const LIVENESS_RECONCILE_INTERVAL_MS = 120_000;

export async function reconcileSessionLiveness(
  platform = process.platform,
): Promise<void> {
  if (!syncServiceRef) return;
  await (await ensureSessionProcess()).runReconcileNow(platform);
}

function resolveSessionId(filePath: string): string {
  const name = path.basename(filePath, ".jsonl");
  if (CLAUDE_UUID_RE.test(name)) return name;
  const parts = filePath.split(path.sep);
  if (parts.includes("subagents")) return name;
  try {
    const head = readFileHead(filePath, 4096);
    const m = head.match(
      /"sessionId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i,
    );
    if (m) return m[1];
  } catch {}
  return name;
}

/**
 * The status to publish when a parked session comes back.
 *
 * The park is the last thing that wrote lastSentAgentStatus for this session,
 * so "hibernated" means the resume reported nothing of its own yet and
 * "connected" is the honest value: the pane is up and no turn is in flight.
 * Anything else is a status the session earned after the park, and re-asserting
 * it is what keeps a mid-turn row from being painted "connected".
 *
 * Writing "hibernated" back is the one answer that cannot be right. The
 * heartbeat re-sends the map's value every 30s, so a park that survived its own
 * wake would latch: a live pane filed as parked with nothing able to correct it.
 */
export function wakeStatusAfterPark(
  stored: AgentStatus | undefined,
): AgentStatus {
  return !stored || stored === "hibernated" ? "connected" : stored;
}

/**
 * A session came back: drop the local mark and clear the server stamp.
 *
 * The write is not gated on the local mark. A daemon restart empties
 * hibernatedSessions, so a session parked before the restart and resumed after
 * it would otherwise keep hibernated_at set on managed_sessions until the stale
 * row cron deleted the row, and that stamp is what tells the inbox a session is
 * parked. The first wake of a session after boot therefore always writes; every
 * later wake writes only if this daemon parked it (hibernationStampCleared),
 * which keeps the common case — a message reaching an already live session — at
 * zero extra Convex writes.
 */
type HibernationStamp = { conversationId?: string; at: number | null };
const pendingHibernationStamps = new Map<string, HibernationStamp>();
const hibernationStampWrites = new Map<string, Promise<void>>();
const sessionStatusWrites = new Map<string, Promise<boolean>>();
type PendingStatusPayload = {
  conversationId: string;
  status: AgentStatus;
  permissionMode?: PermissionMode;
  openTasks?: OpenTaskReport[];
};
type PendingStatusWrite = {
  order: number;
  write: () => Promise<boolean>;
  settle: (ack: boolean) => void;
  payload?: PendingStatusPayload;
};
type SessionStatusQueue = {
  next: number;
  status?: PendingStatusWrite;
  stamp?: PendingStatusWrite;
};
const sessionStatusQueues = new Map<string, SessionStatusQueue>();

function serializeSessionStatus(
  sessionId: string,
  write: () => Promise<boolean>,
  kind: "status" | "stamp" = "status",
  payload?: PendingStatusPayload,
  acknowledgmentTimeoutMs = 30_000,
): Promise<boolean> {
  let queue = sessionStatusQueues.get(sessionId);
  const start = !queue;
  if (!queue) {
    queue = { next: 0 };
    sessionStatusQueues.set(sessionId, queue);
  }
  const previous = queue[kind];
  if (payload && previous?.payload?.conversationId === payload.conversationId) {
    payload.permissionMode ??= previous.payload.permissionMode;
    if (
      SETTLE_STATUSES_WITH_TASKS.has(payload.status) &&
      SETTLE_STATUSES_WITH_TASKS.has(previous.payload.status)
    ) {
      payload.openTasks ??= previous.payload.openTasks;
    }
  }
  previous?.settle(false);
  const result = new Promise<boolean>((resolve) => {
    let settled = false;
    const settle = (acknowledged: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(acknowledged);
    };
    const deadline = setTimeout(() => settle(false), acknowledgmentTimeoutMs);
    queue[kind] = { order: queue.next++, write, settle, payload };
  });
  if (start) {
    const owned = queue;
    const drain = Promise.resolve().then(async () => {
      while (owned.status || owned.stamp) {
        const kind =
          owned.status &&
          (!owned.stamp || owned.status.order < owned.stamp.order)
            ? "status"
            : "stamp";
        const next = owned[kind]!;
        delete owned[kind];
        let acknowledged = false;
        try {
          acknowledged = await next.write();
        } catch (err) {
          log(`[sendAgentStatus] error: ${String(err)}`);
        }
        next.settle(acknowledged === true);
      }
      if (sessionStatusQueues.get(sessionId) === owned) {
        sessionStatusQueues.delete(sessionId);
        sessionStatusWrites.delete(sessionId);
      }
      return true;
    });
    sessionStatusWrites.set(sessionId, drain);
  }
  return result;
}

export const hibernationConcurrencyForTests = {
  sendAgentStatus,
  serializeSessionStatus,
  sessionStatusQueues,
  sessionStatusWrites,
  pendingHibernationStamps,
  hibernationStampWrites,
  hibernationStampCleared,
  pendingOpenTaskReports,
  resumeInFlight,
  resumeInFlightStarted,
  autoResumeSession,
  agentProcessPid,
  openPermissionDialogs,
  accountLifecycleGate,
  hibernationInFlight,
  hibernationEvidenceJobs,
  abandonedEvidenceJobs,
  subagentActivityByParent,
  tmuxTargetLocks,
  freshClaims: (pid: number, registryDir: string) =>
    hookClaimsForPid(pid, { fresh: true, registryDir }),
  setResumeInner: (fn: typeof autoResumeSessionInner | null) => {
    resumeInnerForTests = fn;
  },
  setTransferTouchMs: (ms: number) => {
    resumeTransferTouchMs = ms;
  },
};

function queueHibernationStamp(
  sessionId: string,
  conversationId: string | undefined,
  at: number | null,
): void {
  pendingHibernationStamps.set(sessionId, { conversationId, at });
  if (!hibernationStampWrites.has(sessionId))
    void flushHibernationStamp(sessionId);
}

function flushHibernationStamp(sessionId: string): Promise<void> {
  const running = hibernationStampWrites.get(sessionId);
  if (running) return running;
  const stamp = pendingHibernationStamps.get(sessionId);
  if (!stamp || !syncServiceRef) return Promise.resolve();
  const conversationId =
    stamp.conversationId ?? readConversationCache()[sessionId];
  if (!conversationId) return Promise.resolve();
  const sync = syncServiceRef;
  const write = serializeSessionStatus(
    sessionId,
    async () => {
      if (pendingHibernationStamps.get(sessionId) !== stamp) return false;
      if ((stamp.at !== null) !== hibernatedSessions.has(sessionId))
        return false;
      const status =
        stamp.at === null
          ? wakeStatusAfterPark(lastSentAgentStatus.get(sessionId))
          : "hibernated";
      return sync.updateSessionAgentStatus(
        conversationId,
        status,
        Date.now(),
        undefined,
        undefined,
        undefined,
        stamp.at,
      );
    },
    "stamp",
  )
    .then((confirmed) => {
      if (
        confirmed !== true ||
        pendingHibernationStamps.get(sessionId) !== stamp
      )
        return;
      pendingHibernationStamps.delete(sessionId);
      if (stamp.at === null) {
        if (hibernationStampCleared.size > 5000)
          hibernationStampCleared.clear();
        hibernationStampCleared.set(sessionId, conversationId);
      }
    })
    .finally(() => {
      if (hibernationStampWrites.get(sessionId) !== write) return;
      hibernationStampWrites.delete(sessionId);
      const pending = pendingHibernationStamps.get(sessionId);
      if (pending && pending !== stamp) void flushHibernationStamp(sessionId);
    });
  hibernationStampWrites.set(sessionId, write);
  return write;
}

export async function flushHibernationStamps(): Promise<void> {
  await Promise.all(
    [...pendingHibernationStamps.keys()].map(flushHibernationStamp),
  );
}

function retryHibernationStamps(): void {
  for (const sessionId of pendingHibernationStamps.keys()) {
    if (!hibernationStampWrites.has(sessionId))
      void flushHibernationStamp(sessionId);
  }
}

export function clearHibernationPark(
  sessionId: string,
  conversationId?: string,
  resumed = false,
): Promise<boolean | null | void> | void {
  const pane =
    resumed && !codexOwnedPilot?.ownsThread(sessionId)
      ? resumeSessionCache.get(sessionId)
      : undefined;
  const refresh = pane
    ? tmuxAgentLiveness(pane, sessionId).catch(() => {})
    : undefined;
  expectedHibernationExits.delete(sessionId);
  const parking = hibernationInFlight.get(sessionId);
  if (parking) parking.cancel();
  const wasParked = hibernatedSessions.delete(sessionId);
  lastSentAgentStatus.set(
    sessionId,
    wakeStatusAfterPark(lastSentAgentStatus.get(sessionId)),
  );
  const convId = conversationId ?? readConversationCache()[sessionId];
  if (!wasParked && convId && hibernationStampCleared.get(sessionId) === convId)
    return refresh;
  const pending = pendingHibernationStamps.get(sessionId);
  if (
    pending?.at === null &&
    (!convId || !pending.conversationId || pending.conversationId === convId)
  ) {
    pending.conversationId ??= convId;
    if (!hibernationStampWrites.has(sessionId))
      void flushHibernationStamp(sessionId);
  } else queueHibernationStamp(sessionId, convId, null);
  if (wasParked)
    reaperLog(
      `WOKE session=${sessionId.slice(0, 8)} conv=${(convId || "?").slice(0, 12)}`,
    );
  return refresh;
}

// tmux is the durable source of truth for "is a session for this conversation
// already running?" — unlike startedSessionTmux, which persists to disk and
// reloads stale entries on each daemon construction.
/** When tmux created the pane's session. An adopted pane keeps its real age:
 * stamping the adoption time made every daemon restart turn an old unlinked
 * pane back into a "freshly started" one that blocks its own replacement. */
async function tmuxSessionCreatedAtMs(tmuxSession: string): Promise<number> {
  const { stdout } = await tmuxExec([
    "display-message",
    "-p",
    "-t",
    tmuxSession,
    "#{session_created}",
  ]).catch(() => ({ stdout: "" }));
  const seconds = Number(stdout.trim());
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : Date.now();
}

// Map a storage object's Content-Type to a file extension. The extension must
// match the actual bytes: clients now upload WebP (compressed) as well as the
// PNG/JPEG they always have, and the agent that reads this file should see a
// truthful extension rather than a blanket ".png" (which mislabeled every JPEG).
function imageExtForContentType(contentType: string | null): string {
  const ct = (contentType || "").toLowerCase();
  if (ct.includes("webp")) return "webp";
  if (ct.includes("jpeg") || ct.includes("jpg")) return "jpg";
  if (ct.includes("gif")) return "gif";
  return "png";
}

async function downloadImage(
  storageId: string,
  syncService: SyncService,
): Promise<string | null> {
  const dir = "/tmp/codecast/images";
  // A prior materialization may have used any extension — reuse it if present.
  for (const ext of ["jpg", "png", "webp", "jpeg", "gif", "heic"]) {
    const cached = `${dir}/${storageId}.${ext}`;
    if (fs.existsSync(cached))
      return readableImage(cached, `${dir}/${storageId}`);
  }

  const imageUrl = await syncService.getImageUrl(storageId);
  if (!imageUrl) {
    log(
      `downloadImage: no URL for storage id ${storageId} (auth rejected or file missing)`,
    );
    return null;
  }

  fs.mkdirSync(dir, { recursive: true });

  const resp = await fetch(imageUrl);
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const bytes = Buffer.from(await resp.arrayBuffer());
  const { isHeicImage } = await import("./heicImage.js");
  const ext = isHeicImage(bytes)
    ? "heic"
    : imageExtForContentType(resp.headers.get("content-type"));
  const destPath = `${dir}/${storageId}.${ext}`;
  fs.writeFileSync(destPath, bytes);
  return readableImage(destPath, `${dir}/${storageId}`);
}

/** The file an agent can read for a downloaded image. A HEIC one (older phone
 *  builds uploaded photos as they were, often labelled PNG) is replaced by a
 *  JPEG beside it; without a converter the original path stands. */
async function readableImage(file: string, base: string): Promise<string> {
  if (file.endsWith(".jpg")) return file;
  const head = Buffer.alloc(12);
  try {
    const fd = fs.openSync(file, "r");
    try {
      fs.readSync(fd, head, 0, 12, 0);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return file;
  }
  const { heicToJpeg, isHeicImage } = await import("./heicImage.js");
  if (!isHeicImage(head)) return file;
  const jpg = `${base}.jpg`;
  if (!(await heicToJpeg(file, jpg))) return file;
  fs.rmSync(file, { force: true });
  return jpg;
}

function isSyncPaused(): boolean {
  return (
    process.env.CODE_CHAT_SYNC_PAUSED === "1" ||
    process.env.CODECAST_PAUSED === "1"
  );
}

async function backfillPlanModeFromJSONL(
  syncService: SyncService,
): Promise<void> {
  const claudeProjectsDir = path.join(
    process.env.HOME || "",
    ".claude",
    "projects",
  );
  if (!fs.existsSync(claudeProjectsDir)) return;

  let synced = 0;
  const projectDirs = fs
    .readdirSync(claudeProjectsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);

  for (const dir of projectDirs) {
    const dirPath = path.join(claudeProjectsDir, dir);
    let sessionFiles: string[];
    try {
      sessionFiles = fs
        .readdirSync(dirPath)
        .filter((f) => f.endsWith(".jsonl") && !f.includes("sessions-index"));
    } catch {
      continue;
    }

    const decodedPath = decodeProjectDirName(dir);

    for (const file of sessionFiles) {
      const filePath = path.join(dirPath, file);
      const sessionId = file.replace(".jsonl", "");
      if (planModeSynced.has(sessionId)) continue;

      try {
        // Async read + a yield per file: this walks every transcript (gigabytes
        // here) at boot, and readFileSync back-to-back starved the event loop —
        // the watchdog then killed the daemon mid-boot as "wedged".
        await new Promise((resolve) => setImmediate(resolve));
        const content = await fs.promises.readFile(filePath, "utf-8");
        if (!content.includes("ExitPlanMode")) continue;

        let planContent: string | undefined;
        for (const line of content.split("\n")) {
          if (!line.includes("ExitPlanMode")) continue;
          try {
            const entry = JSON.parse(line);
            const msg = entry.message || entry;
            const blocks = Array.isArray(msg.content) ? msg.content : [];
            for (const block of blocks) {
              if (
                block.type === "tool_use" &&
                block.name === "ExitPlanMode" &&
                block.input?.plan
              ) {
                planContent = block.input.plan;
                break;
              }
            }
          } catch {
            continue;
          }
          if (planContent) break;
        }

        if (!planContent) continue;

        // Trust the transcript cwd over a slug that only resolves to $HOME (a
        // stray $HOME-fallback dir); keep undefined when nothing resolves.
        const projPath =
          decodedPath &&
          decodedPath !== process.env.HOME &&
          fs.existsSync(decodedPath)
            ? decodedPath
            : extractCwd(content) || undefined;
        const planShortId = await syncService.syncPlanFromPlanMode({
          sessionId,
          planContent,
          projectPath: projPath,
        });

        planModeSynced.add(sessionId);
        if (planShortId) planModePlanMap.set(sessionId, planShortId);
        savePlanModeCache();
        synced++;
        log(
          `Backfilled plan_mode plan ${planShortId || "doc-only"} for session ${sessionId.slice(0, 8)}`,
        );
      } catch (err) {
        // Skip individual failures silently
      }
    }
  }

  if (synced > 0)
    log(`Backfilled ${synced} plan_mode plan(s) from JSONL history`);
}

async function waitForConfig(): Promise<{ config: Config; convexUrl: string }> {
  const checkInterval = 30000;
  let lastReason: string | null = null;
  let unchangedRepeats = 0;
  const HEARTBEAT_EVERY = 20; // re-log the same reason every ~10min so it can't slip past log rotation

  while (true) {
    const diag = diagnoseConfig();
    if (diag.ok) {
      return { config: diag.config, convexUrl: diag.convexUrl };
    }
    if (diag.reason !== lastReason) {
      log(diag.reason);
      lastReason = diag.reason;
      unchangedRepeats = 0;
    } else if (++unchangedRepeats >= HEARTBEAT_EVERY) {
      log(diag.reason);
      unchangedRepeats = 0;
    }
    await new Promise((resolve) => setTimeout(resolve, checkInterval));
  }
}

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function isTmuxAgentAlive(
  tmuxSession: string,
  sessionId?: string,
): Promise<boolean> {
  return (await ensureSessionProcess()).isTmuxAgentAlive(
    tmuxSession,
    sessionId,
  );
}

async function tmuxAgentLiveness(
  tmuxSession: string,
  sessionId?: string,
): Promise<boolean | null> {
  return (await ensureSessionProcess()).tmuxAgentLiveness(
    tmuxSession,
    sessionId,
  );
}

async function findAgentPidInTree(
  rootPid: number,
  maxDepth = 4,
): Promise<number | null> {
  return (await ensureSessionProcess()).findAgentPidInTree(rootPid, maxDepth);
}

async function agentProcessVerdict(pid: number): Promise<boolean | null> {
  return (await ensureSessionProcess()).agentProcessVerdict(pid);
}

let skipRespawn = false;

const DAEMON_LAUNCHD_LABEL = "sh.codecast.daemon";
// History import pacing: no age cap, and 250 ms between files (about 4 a
// second, 14k an hour), sequential.
const HISTORY_IMPORT_MAX_AGE_MS = Number.POSITIVE_INFINITY;
const HISTORY_IMPORT_PACE_MS = 250;

// Parse the running instance pid out of `launchctl print gui/<uid>/<label>` output.
// Pure so ownership detection is testable without a live launchd.
export function parseLaunchdPrintPid(printOutput: string): number | null {
  const m = printOutput.match(/^\s*pid = (\d+)\b/m);
  if (!m) return null;
  const pid = parseInt(m[1], 10);
  return Number.isFinite(pid) && pid > 0 ? pid : null;
}

function readLaunchdDaemonJob(): { loaded: boolean; pid: number | null } {
  if (platform !== "darwin" || !process.getuid)
    return { loaded: false, pid: null };
  try {
    const res = spawnSync(
      "launchctl",
      ["print", `gui/${process.getuid()}/${DAEMON_LAUNCHD_LABEL}`],
      {
        encoding: "utf-8",
        timeout: 5000,
      },
    );
    if (res.status !== 0) return { loaded: false, pid: null };
    return { loaded: true, pid: parseLaunchdPrintPid(res.stdout || "") };
  } catch {
    return { loaded: false, pid: null };
  }
}

// The same question for the timers. The sync read above stays for the
// restart and lock paths, which cannot await.
async function readLaunchdDaemonJobAsync(): Promise<{
  loaded: boolean;
  pid: number | null;
}> {
  if (platform !== "darwin" || !process.getuid)
    return { loaded: false, pid: null };
  try {
    const { stdout } = await _execFileAsync(
      "launchctl",
      ["print", `gui/${process.getuid()}/${DAEMON_LAUNCHD_LABEL}`],
      {
        encoding: "utf-8",
        timeout: 5000,
      },
    );
    return { loaded: true, pid: parseLaunchdPrintPid(stdout || "") };
  } catch {
    return { loaded: false, pid: null };
  }
}

// "Managed by launchd" must mean "launchd's supervised instance IS this process".
// The old env probe (XPC_SERVICE_NAME) survives into every {...process.env} child,
// so a self-spawned replacement believed launchd owned it: its restarts went
// through `kickstart -k`, which cannot kill a process that isn't the job instance
// and instead spawned duplicates that lost the pid-file race — while the shell
// watchdog kickstarted the "dead" job every cycle. Ask launchd, not the env.
function isManagedByLaunchd(): boolean {
  return readLaunchdDaemonJob().pid === process.pid;
}
async function isManagedByLaunchdAsync(): Promise<boolean> {
  return (await readLaunchdDaemonJobAsync()).pid === process.pid;
}

// Mutual supervision: the launchd watchdog revives the daemon, and the daemon
// (here) revives the watchdog. As long as either is alive it restores the other,
// so the pair survives sleep, crashes, `cast stop`, and the upgrade/login races
// that can boot one of them out of launchd. Without this the watchdog had no
// backstop — once it was booted out nothing brought it back, and a daemon that
// then died stayed dead (the 30-min outage we hit). Throttled so the periodic
// health tick doesn't shell out to launchctl when the watchdog is already healthy.
//
// "Loaded" is NOT "alive". A StartInterval watchdog was observed wedged at runs=1
// for 27h — launchd listed it as loaded while it had stopped firing entirely, so a
// loaded-only check (the old behavior here) saw "fine" and never revived it. The
// resident watchdog now stamps a heartbeat file every loop; we treat a stale stamp
// as a dead loop and kickstart it, mirroring how the watchdog judges the daemon.
// The detached bootout+bootstrap pair that makes an edited plist take effect:
// launchd caches the job definition at bootstrap time, so kickstart alone would
// keep running the old one. bootout kills us (we are the job instance); the same
// detached shell then bootstraps the rewritten plist. Pure so the wiring is
// testable without killing a live daemon.
export function buildLaunchdPlistReloadCommand(
  uid: number,
  plistPath: string,
): string {
  return `sleep 1; launchctl bootout gui/${uid}/${DAEMON_LAUNCHD_LABEL}; sleep 1; launchctl bootstrap gui/${uid} ${shellEscapeForSh(plistPath)}`;
}

// One-time fleet migration: rewrite a legacy daemon plist that points launchd
// directly at the codecast binary into the /bin/sh + launcher-script form, so the
// login item's BTM identity stops changing on every binary self-update — the
// source of the repeated macOS "codecast can run in the background" notifications
// (see supervision.ts). The existing ProgramArguments are preserved verbatim
// inside the launcher, so compiled and from-source installs both keep their exact
// command. A launcher-form plist that predates a definition change (ProcessType)
// keeps its launcher and only has the plist rewritten. Either way it ends with a
// detached bootout+bootstrap that restarts us under the new definition, after
// which the plist is current and this never fires again. The bootout leaves the
// tmux server and every pane running: tmux is in its own session.
function migrateDaemonPlist(): void {
  const home = process.env.HOME;
  if (!home || !process.getuid) return;
  try {
    const plistPath = path.join(
      home,
      "Library",
      "LaunchAgents",
      "sh.codecast.daemon.plist",
    );
    let content: string;
    try {
      content = fs.readFileSync(plistPath, "utf-8");
    } catch {
      return; // no autostart configured — nothing to migrate
    }
    if (!daemonPlistNeedsUpgrade(content)) return;

    const launcherPath = path.join(CONFIG_DIR, DAEMON_LAUNCHER_FILENAME);
    if (daemonPlistRunsLegacyCommand(content)) {
      const args = extractPlistProgramArguments(content);
      // Only migrate a command we can vouch for — an absolute-path executable that
      // exists. A launcher exec'ing a broken command would crash-loop under KeepAlive.
      if (
        args.length === 0 ||
        !args[0].startsWith("/") ||
        !fs.existsSync(args[0])
      ) {
        log(
          `Daemon plist migration skipped: unrecognized ProgramArguments (${JSON.stringify(args)})`,
        );
        return;
      }
      fs.writeFileSync(
        launcherPath,
        buildDaemonLauncherScript({
          daemonCommand: args.map(shellEscapeForSh).join(" "),
          loginPathFile: path.join(CONFIG_DIR, LOGIN_PATH_FILENAME),
        }),
        { mode: 0o755 },
      );
    } else if (!fs.existsSync(launcherPath)) {
      log(
        `Daemon plist migration skipped: launcher ${launcherPath} is missing`,
      );
      return;
    }
    fs.writeFileSync(
      plistPath,
      buildDaemonPlistXml({ scriptPath: launcherPath, configDir: CONFIG_DIR }),
      { mode: 0o644 },
    );

    logLifecycle(
      "plist_migration",
      `rewrote ${plistPath} to the current definition, reloading job`,
    );
    persistLogQueue(); // the bootout below kills us before exit handlers run
    spawn(
      "sh",
      ["-c", buildLaunchdPlistReloadCommand(process.getuid(), plistPath)],
      {
        detached: true,
        stdio: "ignore",
      },
    ).unref();
  } catch (err) {
    log(
      `Daemon plist migration failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** What the supervision tick should do, from what it observed. Pure so the
 *  branches are testable without launchd. */
export function watchdogSupervisionAction(input: {
  loaded: boolean;
  plistExists: boolean;
  heartbeat: string | null;
  now: number;
  scriptChanged?: boolean;
}): "bootstrap" | "plist_missing" | "kickstart" | "none" {
  if (!input.loaded) return input.plistExists ? "bootstrap" : "plist_missing";
  // Loaded. A stale heartbeat means the loop is wedged or dead.
  return input.scriptChanged ||
    watchdogHeartbeatStale(input.heartbeat, input.now)
    ? "kickstart"
    : "none";
}

let lastWatchdogEnsureAt = 0;
let watchdogEnsureInFlight = false;
// Async: three launchctl calls on the health tick held the loop for their
// whole round trip. The throttle stamp is taken before the first await, and
// the in flight flag keeps the boot call and the tick from overlapping.
export async function ensureWatchdogSupervised(force = false): Promise<void> {
  if (platform !== "darwin" || !process.getuid) return;
  const now = Date.now();
  if (!force && now - lastWatchdogEnsureAt < 4 * 60 * 1000) return;
  if (watchdogEnsureInFlight) return;
  lastWatchdogEnsureAt = now;
  watchdogEnsureInFlight = true;
  try {
    if (!(await isManagedByLaunchdAsync())) return;
    migrateDaemonPlist();
    const uid = process.getuid();
    const domain = `gui/${uid}`;
    const label = "sh.codecast.watchdog";
    const launchctl = (args: string[]): Promise<boolean> =>
      _execFileAsync("launchctl", args, { timeout: 10_000 }).then(
        () => true,
        () => false,
      );
    const plistPath = `${process.env.HOME}/Library/LaunchAgents/${label}.plist`;
    const loaded = await launchctl(["print", `${domain}/${label}`]);
    const scriptPath = path.join(CONFIG_DIR, "watchdog.sh");
    const launcher = await fs.promises
      .readFile(path.join(CONFIG_DIR, DAEMON_LAUNCHER_FILENAME), "utf-8")
      .catch(() => "");
    const { executablePath, args } = getDaemonExecInfo();
    const previousScript = await fs.promises
      .readFile(scriptPath, "utf-8")
      .catch(() => null);
    const script = buildWatchdogShellScript({
      isBinary: args[0] === "--",
      watchdogCommand: [executablePath, "--", "_watchdog"]
        .map(shellEscapeForSh)
        .join(" "),
    });
    const scriptChanged =
      daemonLauncherMatchesCommand(launcher, executablePath, args) &&
      previousScript !== script;
    if (scriptChanged) {
      await fs.promises.writeFile(`${scriptPath}.${process.pid}.tmp`, script, {
        mode: 0o755,
      });
      await fs.promises.rename(`${scriptPath}.${process.pid}.tmp`, scriptPath);
    }
    const heartbeat = loaded
      ? await fs.promises
          .readFile(path.join(CONFIG_DIR, WATCHDOG_HEARTBEAT_FILENAME), "utf-8")
          .catch(() => null)
      : null;
    const action = watchdogSupervisionAction({
      loaded,
      plistExists: fs.existsSync(plistPath),
      heartbeat,
      now,
      scriptChanged,
    });
    switch (action) {
      case "plist_missing":
        log(
          `Watchdog plist missing (${plistPath}): run 'cast setup' to restore supervision`,
        );
        return;
      case "bootstrap":
        log("Watchdog launchd job not loaded: bootstrapping it");
        await launchctl(["bootstrap", domain, plistPath]);
        await launchctl(["kickstart", `${domain}/${label}`]);
        return;
      case "kickstart":
        log(
          scriptChanged
            ? "Watchdog script updated: reloading resident loop"
            : "Watchdog loaded but heartbeat stale: kickstarting the wedged loop",
        );
        if (
          !(await launchctl(["kickstart", "-k", `${domain}/${label}`])) &&
          scriptChanged
        ) {
          if (previousScript === null) await fs.promises.unlink(scriptPath);
          else
            await fs.promises.writeFile(scriptPath, previousScript, {
              mode: 0o755,
            });
        }
        return;
      case "none":
        return;
    }
  } catch (err) {
    log(
      `ensureWatchdogSupervised failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    watchdogEnsureInFlight = false;
  }
}

// Environment for a child daemon this process spawns itself. Strip launchd's job
// marker: the child is NOT the supervised instance, and inheriting the variable is
// how self-spawned daemons used to believe they were.
function replacementEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, CODECAST_RESTART: "1" };
  delete env.XPC_SERVICE_NAME;
  return env;
}

function spawnReplacement(): boolean {
  try {
    const child = spawn(process.execPath, process.argv.slice(1), {
      detached: true,
      stdio: "ignore",
      env: replacementEnv(),
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

// Force launchd to relaunch this job via `kickstart -k` (kill + start). We do NOT
// trust KeepAlive to notice our exit on its own: it has been observed to silently
// not respawn after a self-heal exit, leaving the daemon dead for hours until a
// manual kickstart. kickstart is an explicit imperative that works even when
// KeepAlive is wedged, and because it SIGKILLs us externally it also doesn't depend
// on our own exit timer firing — which matters when we're restarting precisely
// because the timer subsystem is dead (post-sleep). Detached so it outlives our exit.
// `-k` kills the current instance before starting; the brief sleep lets us flush
// and (if timers are alive) exit gracefully first, but the kill makes restart happen
// even if our own exit never does. Pure so the wiring (label, gui/$uid, -k) is testable
// without spawning a real kickstart against the live daemon.
export function buildLaunchdKickstartCommand(uid: number): string {
  return `sleep 1; launchctl kickstart -k gui/${uid}/${DAEMON_LAUNCHD_LABEL}`;
}

function requestLaunchdRestart(): boolean {
  if (platform !== "darwin" || !process.getuid) return false;
  try {
    const uid = process.getuid();
    persistLogQueue(); // SIGKILL skips exit handlers; flush queued logs first
    spawn("sh", ["-c", buildLaunchdKickstartCommand(uid)], {
      detached: true,
      stdio: "ignore",
    }).unref();
    return true;
  } catch {
    return false;
  }
}

// One restart contract for every "exit and come back" path (self-heal, remote
// restart/update, forced update, disk version mismatch). Ownership decides the
// mechanism, and ownership is read from launchd itself — never from the
// environment, which self-spawned children inherit.
function restartDaemonProcess(reason: string): void {
  const drain = /^(?:forced update|event-loop timers stalled)/u.test(reason)
    ? undefined
    : stopProcessExecutionForUpgrade();
  if (drain)
    void drain.then(
      () => finishDaemonRestart(reason),
      () => finishDaemonRestart(reason),
    );
  else finishDaemonRestart(reason);
}

function finishDaemonRestart(reason: string): void {
  const job = readLaunchdDaemonJob();
  const managed = job.pid !== null && job.pid === process.pid;
  log(
    `Restarting daemon (${reason}); launchd job: ${job.loaded ? (managed ? "managed" : "loaded, not ours") : "absent"}`,
  );
  if (managed) {
    // kickstart -k kills us externally in ~1s, so the restart does not depend on
    // our own timers (dead in the post-sleep self-heal case). The delayed exit
    // below only matters if the kickstart never fires; when it works we are gone
    // before the timer runs.
    if (requestLaunchdRestart()) {
      setTimeout(() => process.exit(0), 2000);
      return;
    }
    persistLogQueue();
    process.exit(0); // KeepAlive respawns us
  }
  if (job.loaded) {
    // We are not the instance launchd supervises (a self-spawned lineage).
    // Spawning another unmanaged replacement would perpetuate that lineage and
    // keep the watchdog kickstarting a job it sees as dead. Hand ownership back:
    // free the pid file by exiting and kick the job so launchd's instance wins it.
    skipRespawn = true;
    if (!requestLaunchdRestart()) spawnReplacement();
    persistLogQueue();
    process.exit(0);
  }
  // A systemd unit (provisionLinux.ts: Restart=always, KillMode=process)
  // brings its daemon back on exit. A replacement spawned here would outlive
  // the exit inside the unit's cgroup and hold the pid file, so every restart
  // of the unit exits "already running" and the unit loops every RestartSec
  // forever (28k restarts on the Linux host, 2026-10-16).
  if (supervisedBySystemdUnit()) {
    skipRespawn = true;
    persistLogQueue();
    process.exit(0);
  }
  const spawned = spawnReplacement();
  if (spawned) skipRespawn = true;
  persistLogQueue();
  // Exit synchronously: the replacement is already racing for the pid file, and a
  // timer-deferred exit never happens when the timer subsystem is dead.
  process.exit(0);
}

// Cross-platform self-heal. setInterval/setTimeout do not reliably survive a long
// system sleep (kqueue-timer death on macOS, similar hazards elsewhere): they stop
// firing and never re-arm, so the daemon stays alive but every interval-based safety
// net is dead. We cannot detect that from a timer (the detector would be dead too),
// so we check from event-driven callbacks that DO resume on wake (file watcher, Convex
// socket) and restart through the existing supervisor contract (launchd KeepAlive /
// systemd Restart=always / self-respawn) to get a fresh timer subsystem. No OS-specific
// code. lastEventLoopTick is refreshed by the event-loop monitor every ~30s; if it
// drifts far past that, the monitor's timer is dead rather than merely slow.
let lastEventLoopTick = Date.now();
let lastEventLoopTickMono = performance.now();
let selfHealing = false;
const SELF_HEAL_TICK_STALE_MS = 5 * 60 * 1000;

// Restart only when the event-loop monitor's timer is dead (tick far past its ~30s
// cadence), never when it is merely slow under load, and never twice.
// Staleness is the smaller of the wall gap and the monotonic gap, because the
// monotonic clock stops while the machine is suspended. A wake from hibernate
// shows hours of wall staleness and about none of monotonic: on 2026-09-02 a
// 2234s wall gap restarted a daemon whose timers were fine. A genuinely dead
// timer keeps accruing monotonic staleness and still restarts, one threshold
// after the wake.
export function shouldSelfHeal(
  staleMs: number,
  alreadyHealing: boolean,
  thresholdMs: number = SELF_HEAL_TICK_STALE_MS,
  monoStaleMs: number = staleMs,
): boolean {
  if (alreadyHealing) return false;
  const recoveryThreshold = sawSuspend(staleMs, monoStaleMs)
    ? Math.min(thresholdMs, 90_000)
    : thresholdMs;
  return Math.min(staleMs, monoStaleMs) > recoveryThreshold;
}

function selfHealIfTimersStalled(source: string): void {
  const stale = Date.now() - lastEventLoopTick;
  const monoStale = performance.now() - lastEventLoopTickMono;
  if (!shouldSelfHeal(stale, selfHealing, SELF_HEAL_TICK_STALE_MS, monoStale))
    return;
  selfHealing = true;
  log(
    `[SELF-HEAL] event-loop timer stalled ${Math.round(monoStale / 1000)}s of loop time (${Math.round(stale / 1000)}s wall, timers dead, likely post-sleep), restarting via ${source}`,
  );
  logLifecycle(
    "self_heal_restart",
    `tick stalled ${Math.round(stale / 1000)}s, via ${source}`,
  );
  restartDaemonProcess(`event-loop timers stalled, via ${source}`);
}

// Post-sleep watcher recovery. Distinct from selfHeal (which handles a dead *timer*):
// here the timers are alive but the file watcher's FSEvents stream went silent across
// the sleep WITHOUT erroring. The daemon stays "running, connected" yet stops seeing
// file changes — the queue is empty while a transcript sits unsynced for hours. The
// 60-min idle watcher restart can't catch this because the wake handler keeps re-arming
// lastWatcherEventTime, so a laptop opened more than once an hour never accumulates a
// continuous idle hour. The cure is to stop trusting the watcher across a wake: restart
// it, then sweep for files it may have missed and push their bytes directly.
//
// Pure orchestrator (deps injected) so the order + failure handling is unit-testable,
// mirroring shouldSelfHeal/computeDaemonHealth. The restart is guarded by the same
// Promise.race timeout the watchdog uses — restart() can deadlock bun's File Watcher
// thread on a close→open, and the timeout lets recovery proceed to the sweep regardless.
// The sweep is the real safety net: even if the restart times out, the bytes still ship.
export async function runWakeRecovery(deps: {
  restartWatcher: () => Promise<void>;
  sweep: () => Promise<void>;
  onWatcherRestarted: () => void;
  log: (msg: string) => void;
  logError: (msg: string, err: Error) => void;
  restartTimeoutMs?: number;
}): Promise<void> {
  const timeoutMs = deps.restartTimeoutMs ?? 10_000;
  try {
    await Promise.race([
      deps.restartWatcher(),
      new Promise<never>((_, reject) =>
        setTimeout(
          () =>
            reject(
              new Error(
                `wake watcher restart timeout after ${Math.round(timeoutMs / 1000)}s`,
              ),
            ),
          timeoutMs,
        ),
      ),
    ]);
    deps.onWatcherRestarted();
    deps.log("Wake recovery: file watcher restarted");
  } catch (err) {
    deps.logError(
      "Wake recovery: watcher restart failed (continuing to sweep)",
      err instanceof Error ? err : new Error(String(err)),
    );
  }

  try {
    await deps.sweep();
  } catch (err) {
    deps.logError(
      "Wake recovery: unsynced sweep failed",
      err instanceof Error ? err : new Error(String(err)),
    );
  }
}

const CRASH_FILE = path.join(CONFIG_DIR, "crash-count.json");

function recordCrash(): { count: number; backoffMinutes: number } {
  try {
    let crashes: { count: number; firstCrash: number } = {
      count: 0,
      firstCrash: Date.now(),
    };
    if (fs.existsSync(CRASH_FILE)) {
      crashes = JSON.parse(fs.readFileSync(CRASH_FILE, "utf-8"));
    }
    const windowMs = 30 * 60 * 1000;
    if (Date.now() - crashes.firstCrash > windowMs) {
      crashes = { count: 0, firstCrash: Date.now() };
    }
    crashes.count++;
    fs.writeFileSync(CRASH_FILE, JSON.stringify(crashes));
    const backoffMinutes =
      crashes.count <= 3 ? 0 : Math.min(crashes.count * 2, 30);
    return { count: crashes.count, backoffMinutes };
  } catch {
    return { count: 1, backoffMinutes: 0 };
  }
}

function clearCrashCount(): void {
  try {
    if (fs.existsSync(CRASH_FILE)) fs.unlinkSync(CRASH_FILE);
  } catch {}
}

function readPidFile(pidFile: string): number | null {
  try {
    const pid = parseInt(fs.readFileSync(pidFile, "utf-8").trim(), 10);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export function tryAcquirePidFileLock(
  pidFile: string,
  pid: number,
  options: {
    nowMs?: number;
    staleGraceMs?: number;
    isProcessRunning?: (pid: number) => boolean;
  } = {},
): boolean {
  const nowMs = options.nowMs ?? Date.now();
  const staleGraceMs = options.staleGraceMs ?? PID_FILE_STALE_GRACE_MS;
  const isPidRunning = options.isProcessRunning ?? isProcessRunning;

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = fs.openSync(pidFile, "wx", 0o600);
      try {
        fs.writeFileSync(fd, `${pid}\n`);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") return false;
    }

    const existingPid = readPidFile(pidFile);
    if (existingPid === pid) return true;
    if (existingPid && isPidRunning(existingPid)) return false;

    let stat: fs.Stats;
    try {
      stat = fs.statSync(pidFile);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") continue;
      return false;
    }

    if (nowMs - stat.mtimeMs < staleGraceMs) {
      return false;
    }

    try {
      fs.unlinkSync(pidFile);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") continue;
      return false;
    }
  }

  return false;
}

export function releasePidFileIfOwned(pidFile: string, pid: number): boolean {
  if (readPidFile(pidFile) !== pid) return false;
  try {
    fs.unlinkSync(pidFile);
    return true;
  } catch {
    return false;
  }
}

function acquireLock(): boolean {
  const underLaunchd = isManagedByLaunchd();

  if (underLaunchd) {
    // We are the instance launchd supervises — the rightful pid-file owner. A live
    // holder that isn't us is a rogue from a self-spawned lineage; deferring to it
    // ("already running, exiting") sustains the watchdog's kickstart storm, spawning
    // a doomed duplicate every cycle. Take over instead.
    const holder = readPidFile(PID_FILE);
    if (holder && holder !== process.pid && isProcessRunning(holder)) {
      log(`Killing rogue daemon ${holder} (launchd instance taking over)`);
      try {
        process.kill(holder, "SIGKILL");
      } catch {}
      releasePidFileIfOwned(PID_FILE, holder);
    }
  }

  // The pid file is the only thing consulted here, and deliberately so. A
  // daemon whose pid file is gone is swept AFTER this process has won the lock
  // and opened its listener (sweepOrphanDaemons), because a `ps` on this
  // machine has run for 26 seconds and the boot blackout is what unit D1 just
  // shortened.
  return tryAcquirePidFileLock(PID_FILE, process.pid);
}

// The stamps describe whichever daemon holds the lock, so clear them only when
// no live daemon does. A second daemon on its way out used to erase the running
// one's version and build id, and an absent build id turns the restart veto
// off, which bounces a daemon nobody needed to bounce. The guard cannot be "do
// I own the pid file": `cast stop` unlinks the pid file before the daemon gets
// here, so ownership alone would leave the stamps behind after every stop.
// Both exit paths call this, the graceful one and the hard exit timer.
function clearDaemonStampsIfUnheld(): void {
  const stampHolder = readPidFile(PID_FILE);
  if (
    stampHolder &&
    stampHolder !== process.pid &&
    isProcessRunning(stampHolder)
  )
    return;
  try {
    fs.unlinkSync(VERSION_FILE);
  } catch {}
  try {
    fs.unlinkSync(BUILD_FILE);
  } catch {}
}

// Whether the orphan sweep has run this boot. It is a boot step, not a loop.
let orphanDaemonSweepDone = false;

/**
 * Kill any other daemon process on this machine, once, after this one holds the
 * pid file and answers on its port.
 *
 * Matched off the process table, not `pgrep -f daemon.ts`, which only ever saw
 * a source install: a built JS or binary daemon went unnoticed and both kept
 * running. What it must never match is the LEGITIMATE incumbent. By the time
 * this runs, this process owns the pid file, so a daemon still holding a live
 * pid file is a holder we lost a race to and is left alone. Everything else has
 * no lock and is a split brain.
 *
 * SIGTERM first, then SIGKILL, so the victim releases its own resources and
 * flushes its retry queue instead of dropping it.
 */
async function sweepOrphanDaemons(): Promise<void> {
  if (orphanDaemonSweepDone) return;
  orphanDaemonSweepDone = true;
  try {
    const holder = readPidFile(PID_FILE);
    const protectedPid =
      holder && holder !== process.pid && isProcessRunning(holder)
        ? holder
        : null;
    const rows = findOtherDaemonRows(
      await snapshotProcessTableAsync({ timeout: 15_000 }),
    );
    const daemons = (await filterSameConfigDirDaemons(rows, CONFIG_DIR)).filter(
      (p) => p.pid !== protectedPid && isProcessRunning(p.pid),
    );
    if (daemons.length === 0) return;
    log(
      `Sweeping ${daemons.length} orphan daemon process(es): ${daemons.map((p) => p.pid).join(", ")}`,
    );
    const { killed } = await killProcessTree(daemons, DAEMON_STOP_SIGKILL_MS);
    if (killed > 0)
      log(`Orphan daemon sweep hard killed ${killed} process(es)`);
  } catch {}
}

/**
 * Kill tmux server generations the live server has orphaned.
 *
 * When the default socket file is replaced, the previous server keeps running
 * unreachable, holding every pane and agent of its generation — invisible to
 * `tmux list-sessions`, so the daemon re-resumes the same session ids on the
 * new server and doubles every agent. `cast doctor` has found these for a while
 * behind --reap-tmux; this is the same detector, run automatically.
 *
 * Every guard lives in staleTmuxServerKillPlan so it can be tested without a
 * process table: no kills when tmux cannot name the live server, no kills of
 * another account's server, and no kill of a server whose tree holds this
 * daemon.
 */
async function sweepStaleTmuxServers(restored = false): Promise<void> {
  if (shouldSkipStaleTmuxSweep()) return;
  try {
    const procs = await snapshotProcessTableAsync({ timeout: 15_000 });
    const livePid = await liveTmuxServerPid();
    const {
      kill: stale,
      restore,
      selfHosted,
      refused,
    } = staleTmuxServerKillPlan(procs, livePid, process.getuid?.());
    if (refused) {
      log(`[TMUX-SWEEP] WARNING: ${refused} — skipping the sweep`);
      return;
    }
    for (const server of restore) {
      // Asked once per sweep: a server that will not retake the socket is left
      // running beside the live one rather than killed with its agents.
      if (restored) {
        log(
          `[TMUX-SWEEP] WARNING: tmux server pid ${server.pid} holds ${server.agents} agent(s) and is still not the live one (pid ${livePid}); leaving both up`,
        );
        return;
      }
      log(
        `[TMUX-SWEEP] WARNING: tmux server pid ${server.pid} holding ${server.agents} agent(s) lost the default socket to pid ${livePid}; handing the socket back`,
      );
      if (await restoreTmuxServerSocket(server.pid)) {
        log(`[TMUX-SWEEP] tmux server pid ${server.pid} is live again`);
        return sweepStaleTmuxServers(true);
      }
      log(
        `[TMUX-SWEEP] WARNING: tmux server pid ${server.pid} did not retake the socket; leaving both up`,
      );
      return;
    }
    for (const server of selfHosted) {
      log(
        `[TMUX-SWEEP] WARNING: stale tmux server pid ${server.pid} holds this daemon, so it stays up. Restart the daemon from outside tmux to let the sweep retire it.`,
      );
    }
    if (stale.length === 0) {
      // One line an hour, so a sweep that has quietly stopped running looks
      // different from one with nothing to do.
      if (selfHosted.length === 0)
        log(`[TMUX-SWEEP] one server on the default socket (pid ${livePid})`);
      return;
    }
    for (const server of stale) {
      log(
        `[TMUX-SWEEP] WARNING: killing stale tmux server pid ${server.pid} holding ${server.tree.length} process(es), ${server.agents} agent(s) (live server is ${livePid})`,
      );
      await killProcessTree([...server.tree, server.row]);
    }
  } catch (err) {
    log(`[TMUX-SWEEP] sweep error: ${(err as Error)?.message ?? err}`);
  }
}

// The watchdog's three stale sweeps differ only in where they look and what
// makes one file stale; skipping a missing tree, ignoring anything older than
// maxAgeMs and returning newest first is common to all three. The walk is async
// so a sweep over tens of thousands of transcripts never pins the loop.
async function findStaleFiles(
  root: string,
  walk: WalkOptions,
  maxAgeMs: number,
  isStale: (file: WalkFile) => boolean,
): Promise<string[]> {
  if (!fs.existsSync(root)) return [];
  const now = Date.now();
  const stale: WalkFile[] = [];
  await walkFiles(root, walk, (f) => {
    if (now - f.stat.mtimeMs > maxAgeMs) return;
    try {
      if (isStale(f)) stale.push(f);
    } catch {
      // unreadable this pass
    }
  });
  stale.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
  return stale.map((f) => f.path);
}

export async function findStaleSessionFiles(
  maxAgeMs: number = 7 * 24 * 60 * 60 * 1000,
): Promise<string[]> {
  const perRoot = [];
  for (const root of claudeProjectsDirs()) {
    perRoot.push(
      await findStaleFiles(
        root,
        {
          policy: { dirs: "claudeWatch", files: "jsonl" },
          maxDepth: 6,
          dirFilter: watchDirFilter,
          fileFilter: (rel) => rel.endsWith(".jsonl"),
        },
        maxAgeMs,
        (f) =>
          watchFilter(f.rel) &&
          shouldTreatClaudeFileAsStale(f.stat, getSyncRecord(f.path)),
      ),
    );
  }
  return perRoot.flat();
}

export function shouldTreatClaudeFileAsStale(
  fileStat: { mtimeMs: number; size: number },
  syncRecord: SyncRecord | null,
): boolean {
  if (!syncRecord) {
    return true;
  }
  if (
    !syncRecord.isLegacyFallback &&
    fileStat.mtimeMs > syncRecord.lastSyncedAt
  ) {
    return true;
  }
  return fileStat.size > syncRecord.lastSyncedPosition;
}

// Defined in codexWatcher.ts so the `cast status` stuck-sync report (index.ts) can
// share it without importing the whole daemon module. Re-exported here for existing
// importers of "./daemon.js" (e.g. daemon.stale.test.ts).
export { isAppServerManagedCodexSessionHead };

// A codex transcript the app server manages is written by that server, not by
// us, so a position behind its size is expected and not stale.
export function findStaleCodexSessionFiles(
  maxAgeMs: number = 7 * 24 * 60 * 60 * 1000,
): Promise<string[]> {
  return findStaleFiles(
    path.join(process.env.HOME || "", ".codex", "sessions"),
    {
      policy: { files: "jsonl" },
      fileFilter: (rel) => rel.endsWith(".jsonl"),
      excludeCodexAppServer: true,
    },
    maxAgeMs,
    (f) => f.stat.size !== getPosition(f.path),
  );
}

function detectCursorPath(): string {
  const platform = process.platform;
  const home = process.env.HOME || "";

  if (platform === "darwin") {
    return path.join(home, "Library", "Application Support", "Cursor");
  } else if (platform === "linux") {
    return path.join(home, ".config", "Cursor");
  } else if (platform === "win32") {
    return path.join(process.env.APPDATA || "", "Cursor");
  }

  return path.join(home, ".cursor");
}

function getCursorWorkspaceStoragePath(): string | null {
  const cursorPath = detectCursorPath();
  const workspaceStoragePath = path.join(
    cursorPath,
    "User",
    "workspaceStorage",
  );
  if (!fs.existsSync(workspaceStoragePath)) {
    return null;
  }
  return workspaceStoragePath;
}

function getCursorWorkspaceFolderPath(
  workspaceStorageDir: string,
): string | null {
  const workspaceJsonPath = path.join(workspaceStorageDir, "workspace.json");
  try {
    if (!fs.existsSync(workspaceJsonPath)) {
      return null;
    }
    const content = fs.readFileSync(workspaceJsonPath, "utf-8");
    const data = JSON.parse(content);

    const folderUri = data.folder || data.workspace;
    if (!folderUri) {
      return null;
    }

    if (folderUri.startsWith("file://")) {
      const decoded = decodeURIComponent(folderUri.slice(7));
      if (process.platform === "win32" && decoded.match(/^\/[A-Z]:/i)) {
        return decoded.slice(1);
      }
      return decoded;
    }

    return folderUri;
  } catch {
    return null;
  }
}

function getCursorMaxRowId(dbPath: string): number {
  let db: Database | null = null;
  try {
    db = new Database(cursorDbOpenPath(dbPath), { readonly: true });

    const tableExists = db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='ItemTable'",
      )
      .get();

    if (!tableExists) {
      return 0;
    }

    const maxRowIdResult = db
      .query<{ maxRowId: number | null }, []>(
        "SELECT MAX(rowid) as maxRowId FROM ItemTable WHERE key = 'workbench.panel.aichat.view.aichat.chatdata'",
      )
      .get();

    return maxRowIdResult?.maxRowId ?? 0;
  } catch {
    return 0;
  } finally {
    if (db) {
      db.close();
    }
  }
}

export async function findWorkspacePathForCursorConversation(
  sessionId: string,
): Promise<string | null> {
  const home = process.env.HOME || "";
  const root = path.join(detectCursorPath(), "User", "workspaceStorage");
  const job: Extract<ScanJob, { name: "cursorWorkspace" }> = {
    name: "cursorWorkspace",
    home,
    root,
    sessionId,
  };
  let workspacePath: string | null;
  if (daemonWorkersEnabled()) {
    const rows = await collectScan(job);
    if (rows.length !== 1 || rows[0].type !== "cursorWorkspace")
      throw new Error("invalid Cursor workspace observation");
    workspacePath = rows[0].workspacePath;
  } else {
    const { findCursorWorkspace } =
      await import("./workers/cursorObservation.js");
    workspacePath = await findCursorWorkspace(job);
  }
  if (
    home !== (process.env.HOME || "") ||
    root !== path.join(detectCursorPath(), "User", "workspaceStorage")
  )
    throw new ScanCancelled("Cursor root changed");
  return workspacePath;
}

const HEARTBEAT_INTERVAL_MS = 30_000;

export function createTranscriptHandoffHost(
  deps: TranscriptSyncDeps,
  hooks: {
    onWorkflowSnapshot?: (
      filePath: string,
      sessionId: string,
      workflowRunId: string,
      projectPath: string,
    ) => void;
    onLiveWorkflowFile?: (filePath: string, projectPath: string) => void;
  } = {},
): TranscriptWatcherHandoffHost {
  return {
    isAuthExpired: () => Boolean(readDaemonState()?.authExpired),
    isSyncPaused: () => isSyncPaused(),
    log,
    logError,
    onWatcherEvent: (timestamp) => {
      lastWatcherEventTime = timestamp;
    },
    retryOwners: transcriptRetryOwners,
    debounceMs: MESSAGE_SYNC_DEBOUNCE,
    opencodeDbPath,
    scopeRefusal: (projectPath, launched) =>
      transcriptScopeRefusal(projectPath, deps.config, launched),
    launchedTranscript: (sessionId, filePath) =>
      launchedTranscript(sessionId, filePath),
    findWorkspacePathForCursorConversation,
    cursorTranscriptSessionId,
    resolveTranscriptProjectPath,
    directoryExists: (dirPath) => {
      try {
        return fs.statSync(dirPath).isDirectory();
      } catch {
        return false;
      }
    },
    chooseSessionTranscript,
    onClaudeActivity: () => {
      selfHealIfTimersStalled("watcher");
      touchHostActivity();
    },
    onWorkflowSnapshot: (filePath, sessionId, workflowRunId, projectPath) => {
      hooks.onWorkflowSnapshot?.(
        filePath,
        sessionId,
        workflowRunId,
        projectPath,
      );
    },
    onLiveWorkflowFile: (filePath, projectPath) => {
      hooks.onLiveWorkflowFile?.(filePath, projectPath);
    },
    onLearnSessionFile: (sessionId, filePath) => {
      learnSessionFile(sessionId, { path: filePath, agentType: "claude" });
    },
    syncClaudeTranscript: (
      filePath,
      sessionId,
      projectPath,
      parentConversationId,
    ) =>
      processSessionFile(
        filePath,
        sessionId,
        projectPath,
        deps.syncService,
        deps.config.user_id!,
        deps.config.team_id,
        deps.conversationCache,
        deps.retryQueue,
        deps.pendingMessages,
        deps.titleCache,
        deps.updateState,
        parentConversationId,
      ),
    syncCursorTranscript: (filePath, sessionId) =>
      processCursorTranscriptFile(
        filePath,
        sessionId,
        deps.syncService,
        deps.config.user_id!,
        deps.config.team_id,
        deps.conversationCache,
        deps.retryQueue,
        deps.pendingMessages,
        deps.updateState,
      ),
    syncCursorDatabase: (dbPath, sessionId, workspacePath) =>
      processCursorSession(
        dbPath,
        sessionId,
        workspacePath,
        deps.syncService,
        deps.config.user_id!,
        deps.config.team_id,
        deps.conversationCache,
        deps.retryQueue,
        deps.pendingMessages,
        deps.updateState,
      ),
  };
}

interface StaleCursorSession {
  sessionId: string;
  workspacePath: string;
  dbPath: string;
  mtimeMs: number;
}

// The last sweep's row count per db, keyed on the newest of the db and its
// wal mtime: a write lands in the wal first and the db's own mtime only moves
// on checkpoint (the same rule cursorWatcher uses). The sqlite open is the
// one sync step here, so it runs only for a db that changed since last time;
// the position compare still runs every sweep, so a failed sync is retried.
const cursorStaleSweepSeen = new Map<
  string,
  { mtimeMs: number; maxRowId: number; workspacePath?: string | null }
>();
export async function findStaleCursorSessions(
  maxAgeMs: number = 7 * 24 * 60 * 60 * 1000,
): Promise<StaleCursorSession[]> {
  const workspaceStoragePath = getCursorWorkspaceStoragePath();
  if (!workspaceStoragePath) return [];
  const now = Date.now();
  const newestByDb = new Map<string, number>();
  await walkFiles(
    workspaceStoragePath,
    {
      policy: { files: "cursorDb" },
      maxDepth: 2,
      fileFilter: (rel) => /state\.vscdb(-wal)?$/.test(rel),
    },
    (f) => {
      const dbPath = f.path.endsWith("-wal")
        ? f.path.slice(0, -"-wal".length)
        : f.path;
      newestByDb.set(
        dbPath,
        Math.max(newestByDb.get(dbPath) ?? 0, f.stat.mtimeMs),
      );
    },
  );

  if (daemonWorkersEnabled()) {
    const changed = [...newestByDb]
      .filter(
        ([file, mtimeMs]) =>
          now - mtimeMs <= maxAgeMs &&
          cursorStaleSweepSeen.get(file)?.mtimeMs !== mtimeMs,
      )
      .map(([file]) => file);
    for (let i = 0; i < changed.length; i += 128) {
      const paths = changed.slice(i, i + 128);
      const rows = await collectScan({ name: "cursorDatabases", paths });
      for (const row of rows) {
        if (row.type === "cursorError") continue;
        if (row.type !== "cursorDb")
          throw new Error("invalid cursor observation");
        cursorStaleSweepSeen.set(row.path, {
          mtimeMs: newestByDb.get(row.path)!,
          maxRowId: row.maxRowId ?? 0,
          workspacePath: row.workspacePath,
        });
      }
      await yieldScanBatch();
    }
  }
  const staleSessions: StaleCursorSession[] = [];
  let applied = 0;
  for (const [dbPath, mtimeMs] of newestByDb) {
    if (++applied % 128 === 0) await yieldScanBatch();
    if (now - mtimeMs > maxAgeMs) continue;
    try {
      let seen = cursorStaleSweepSeen.get(dbPath);
      if (!seen || seen.mtimeMs !== mtimeMs) {
        if (daemonWorkersEnabled()) continue;
        seen = {
          mtimeMs,
          maxRowId: timeSyncFs("getCursorMaxRowId", dbPath, () =>
            getCursorMaxRowId(dbPath),
          ),
        };
        cursorStaleSweepSeen.set(dbPath, seen);
      }
      if (seen.maxRowId <= 0) continue;
      if (seen.maxRowId <= getPosition(dbPath)) continue;

      const workspaceStorageDir = path.dirname(dbPath);
      const workspaceHash = path.basename(workspaceStorageDir);
      staleSessions.push({
        sessionId: workspaceHash,
        workspacePath:
          (seen.workspacePath === undefined
            ? getCursorWorkspaceFolderPath(workspaceStorageDir)
            : seen.workspacePath) || workspaceHash,
        dbPath,
        mtimeMs,
      });
    } catch {
      continue;
    }
  }

  staleSessions.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return staleSessions;
}

export function findStaleCursorTranscriptFiles(
  maxAgeMs: number = 7 * 24 * 60 * 60 * 1000,
): Promise<string[]> {
  return findStaleFiles(
    path.join(process.env.HOME || "", ".cursor", "projects"),
    { policy: { files: "cursorStale" }, fileFilter: isCursorTranscriptPath },
    maxAgeMs,
    (f) => f.stat.size !== getPosition(f.path),
  );
}

// The daemon's sync state a transcript pass runs against.
interface TranscriptSyncDeps {
  config: Config;
  syncService: SyncService;
  conversationCache: ConversationCache;
  retryQueue: RetryQueue;
  pendingMessages: PendingMessages;
  titleCache: TitleCache;
  updateState: () => void;
}

interface WatchdogDependencies extends TranscriptSyncDeps {
  watcher: SessionWatcher;
  handoff: TranscriptWatcherHandoffHost;
  syncStaleCursorTranscript: (filePath: string) => Promise<void>;
}

function compareVersions(a: string, b: string): number {
  const partsA = a.split(".").map(Number);
  const partsB = b.split(".").map(Number);
  for (let i = 0; i < Math.max(partsA.length, partsB.length); i++) {
    const numA = partsA[i] || 0;
    const numB = partsB[i] || 0;
    if (numA > numB) return 1;
    if (numA < numB) return -1;
  }
  return 0;
}

let forcedUpdateDeclinedFor: string | null = null;
async function checkForForcedUpdate(
  syncService: SyncService,
): Promise<boolean> {
  try {
    const minVersion = await syncService.getMinCliVersion();
    if (!minVersion) return false;

    const currentVersion = getVersion();
    if (compareVersions(currentVersion, minVersion) < 0) {
      // The user turned automatic updates off: the device page shows that an
      // update is required, and the update waits for someone to ask for it.
      // A managed install (Codecast.pkg) waits for the MDM to ship a newer pkg.
      if (readConfig()?.auto_update === false || isManagedInstall()) {
        if (forcedUpdateDeclinedFor !== minVersion) {
          log(
            `[UPDATE] v${currentVersion} is below the minimum v${minVersion}; ${isManagedInstall() ? "installed by the organization's MDM, so waiting for a newer Codecast.pkg" : "automatic update is off, so waiting for a manual update"}`,
          );
          forcedUpdateDeclinedFor = minVersion;
        }
        return false;
      }
      logLifecycle(
        "forced_update_start",
        `current=${currentVersion} min=${minVersion}`,
      );
      await flushRemoteLogs();
      const result = await performUpdate();
      if (result.success) {
        logLifecycle(
          "forced_update_complete",
          `Binary replaced from v${currentVersion}, target>=${minVersion}`,
        );
        await flushRemoteLogs();
        restartDaemonProcess(`forced update to >=${minVersion}`);
      } else {
        logLifecycle(
          "forced_update_failed",
          `current=${currentVersion} target>=${minVersion} error=${result.error}`,
        );
        await flushRemoteLogs();
      }
      return false;
    }
    return false;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    logError(
      `Forced update check failed`,
      err instanceof Error ? err : undefined,
    );
    return false;
  }
}

async function readDiskBuildId(): Promise<string | null> {
  for (const name of ["daemonBuildId.ts", "daemonBuildId.js"]) {
    try {
      const content = await fs.promises.readFile(
        path.join(__dirname, name),
        "utf-8",
      );
      const match = content.match(BUILD_ID_RE);
      if (match) return match[1];
    } catch {}
  }
  return null;
}

// A cloud host keeps its own disk (hostDiskSweep.ts): every few hours, and
// sooner when it runs short.
const HOST_SWEEP_INTERVAL_MS = 6 * 3600_000;
const HOST_SWEEP_LOW_DISK_SPACING_MS = 30 * 60_000;
const HOST_SWEEP_LOW_DISK_SHARE = 0.15;
let lastHostSweepAt = 0;
let hostSweepInFlight = false;

async function sweepHostDiskIfDue(): Promise<void> {
  if (!isRemoteDevice() || hostSweepInFlight || !syncServiceRef) return;
  const workDir = path.join(process.env.HOME || "", "work");
  const free = freeDiskShare(process.env.HOME || "/");
  const sinceLast = Date.now() - lastHostSweepAt;
  // A run that failed on the full disk (diskFull.ts) holds the machine's line runs until the sweep frees room.
  const low =
    (free !== null && free < HOST_SWEEP_LOW_DISK_SHARE) ||
    diskFullHold(process.env.HOME || "/") !== null;
  if (
    sinceLast < (low ? HOST_SWEEP_LOW_DISK_SPACING_MS : HOST_SWEEP_INTERVAL_MS)
  )
    return;
  hostSweepInFlight = true;
  lastHostSweepAt = Date.now();
  try {
    const rows = await syncServiceRef.liveSessionsOnThisDevice();
    const inUsePaths = rows
      .flatMap((r) => [r.project_path, r.cloud_checkout_path])
      .filter((p): p is string => !!p);
    const r = await sweepHostDisk({
      workDir,
      checkouts: await enumerateLocalRootsAsync(process.env.HOME || ""),
      inUsePaths,
      runTreesInUse: runTreesInUseVia(liveWorkflowRunIds),
      log,
    });
    log(
      `[DISK] sweep${low && free !== null ? ` (disk ${Math.round((1 - free) * 100)}% full)` : ""}: released ${r.released.length}, kept ${r.kept.length}${
        r.kept.length
          ? ` (${r.kept
              .slice(0, 5)
              .map((k) => `${path.basename(k.path)}: ${k.reason}`)
              .join("; ")})`
          : ""
      }`,
    );
  } catch (err) {
    log(
      `[DISK] sweep failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    hostSweepInFlight = false;
  }
}

// Source mode: restart onto the source when the daemon's own code changes
// (sourceRestart.ts). The id comes from a child process so hashing the import
// closure never blocks this loop.
const SOURCE_RESTART_FILE = path.join(CONFIG_DIR, "source-restart.json");
const CLI_ROOT = path.resolve(__dirname, "..");
let sourceRestartState: SourceRestartState | null = null;
let sourceCheckInFlight = false;

async function sourceBuildIdOnDisk(): Promise<string | null> {
  const { stdout } = await _execFileAsync(
    process.execPath,
    [path.join(CLI_ROOT, "scripts", "stamp-daemon-build-id.ts"), "--print"],
    { timeout: 120_000 },
  );
  const id = String(stdout).trim();
  return BUILD_ID_VALUE_RE.test(id) ? id : null;
}

async function checkSourceChanged(): Promise<void> {
  if (
    !isDevMode() ||
    sourceCheckInFlight ||
    !fs.existsSync(path.join(CLI_ROOT, "scripts", "stamp-daemon-build-id.ts"))
  )
    return;
  sourceCheckInFlight = true;
  try {
    const observed = await sourceBuildIdOnDisk();
    if (!observed) return;
    if (!sourceRestartState) {
      let lastRestartAt: number | undefined;
      try {
        lastRestartAt = JSON.parse(
          fs.readFileSync(SOURCE_RESTART_FILE, "utf-8"),
        ).lastRestartAt;
      } catch {}
      sourceRestartState = {
        bootId: observed,
        ...(typeof lastRestartAt === "number" ? { lastRestartAt } : {}),
      };
      log(
        `[SOURCE] running daemon source ${observed}; restarts onto changes once they hold still`,
      );
      return;
    }
    const overloaded =
      os.loadavg()[0] / Math.max(1, os.cpus().length) >=
      BOOT_LOAD_RATIO_CAUTIOUS;
    const next = decideSourceRestart(
      sourceRestartState,
      observed,
      Date.now(),
      overloaded,
    );
    if (
      next.state.pendingId !== sourceRestartState.pendingId &&
      next.state.pendingId
    )
      log(
        `[SOURCE] daemon code changed on disk (${sourceRestartState.bootId} -> ${next.state.pendingId}); restarting once it holds still`,
      );
    sourceRestartState = next.state;
    if (!next.restart || processExecutionHasWorkInFlight()) return;
    // A tree mid-edit can fail to load; never restart into code that does not build.
    const out = fs.mkdtempSync(path.join(CONFIG_DIR, "tmp-daemon-check-"));
    try {
      await _execFileAsync(
        process.execPath,
        [
          "build",
          path.join(CLI_ROOT, "src", "daemon.ts"),
          "--target=bun",
          "--outdir",
          out,
        ],
        { cwd: CLI_ROOT, timeout: 300_000 },
      );
    } catch (err) {
      log(
        `[SOURCE] not restarting onto ${observed}: it does not build (${(err instanceof Error ? err.message : String(err)).slice(0, 300)})`,
      );
      sourceRestartState = { ...sourceRestartState, pendingSince: Date.now() };
      return;
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
    try {
      fs.writeFileSync(
        SOURCE_RESTART_FILE,
        JSON.stringify({ lastRestartAt: Date.now(), to: observed }),
        { mode: 0o600 },
      );
    } catch {}
    if (processExecutionHasWorkInFlight()) return;
    logLifecycle(
      "source_change_restart",
      `${sourceRestartState.bootId} -> ${observed}`,
    );
    await flushRemoteLogs().catch(() => {});
    restartDaemonProcess(
      `daemon source changed (${sourceRestartState.bootId} -> ${observed})`,
    );
  } catch (err) {
    log(
      `[SOURCE] source check failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    sourceCheckInFlight = false;
  }
}

// The disk version this daemon has already stood down for. Logged once, not
// once every five minutes.
let vetoedDiskVersion: string | null = null;

async function checkDiskVersionMismatch(): Promise<void> {
  try {
    const pkg = JSON.parse(
      await fs.promises.readFile(
        path.join(__dirname, "../package.json"),
        "utf-8",
      ),
    );
    if (
      pkg.name !== "@codecast/cli" ||
      typeof pkg.version !== "string" ||
      !/^\d+\.\d+\.\d+$/.test(pkg.version)
    )
      return;
    const diskVersion = pkg.version;
    if (processExecutionHasWorkInFlight()) return;
    if (diskVersion !== daemonVersion) {
      // A version bump that did not touch daemon code is not worth a restart:
      // this daemon may hold hundreds of live panes. Read the build id stamped
      // beside the code on disk and stand down when it matches what we run.
      // Unknown id (an older tree, an unreadable file) keeps the old behavior.
      const diskBuildId = await readDiskBuildId();
      if (daemonBuildUnchanged(DAEMON_BUILD_ID, diskBuildId)) {
        // This check runs every 5 minutes and the veto is a steady state, so
        // say it once per disk version. Repeating it forever would bury the
        // freeze and delivery evidence operators read this file for.
        if (vetoedDiskVersion !== diskVersion) {
          vetoedDiskVersion = diskVersion;
          log(
            `Disk version mismatch: running=${daemonVersion} disk=${diskVersion}, but the daemon build id is unchanged (${DAEMON_BUILD_ID}), not restarting`,
          );
        }
        return;
      }
      log(
        `Disk version mismatch: running=${daemonVersion} disk=${diskVersion}, restarting`,
      );
      logLifecycle(
        "version_mismatch_restart",
        `${daemonVersion} -> ${diskVersion}`,
      );
      flushRemoteLogs()
        .then(() => restartDaemonProcess("disk version mismatch"))
        .catch(() => restartDaemonProcess("disk version mismatch"));
    }
  } catch {}
}

// A frozen event loop is invisible after the fact: nothing runs, so nothing
// logs, and the 30s monitor only says "a gap happened". This fine probe ticks
// every 500ms and names the freeze the moment the loop unblocks — how long,
// and how much CPU the process burned meanwhile (near zero = blocked in a
// syscall/child wait; near wall = pinned by our own compute). Paired with the
// per-call [SLOW-SYNC-SPAWN] report from proc.ts, a stall reads as "the loop
// froze 40s, and here are the sync spawns that ran inside it".
const LOOP_FREEZE_PROBE_INTERVAL_MS = 500;
const LOOP_FREEZE_REPORT_MS = 5_000;

// Aggregate JSC sampling-profiler traces into "the functions the loop spent its
// time in", so a freeze report can name the code that pinned it. Counts every
// frame on every stack (not just the leaf): the leaf is often a tiny helper,
// while the frame the reader can act on — the sync sweep driving it — appears
// mid-stack. Self-recursion is deduped per trace so a deep recursive walk
// doesn't count once per level. Exported for tests.
// Rolling ledger of loop freezes so the heartbeat can report how much of the
// last minute the daemon was blocked. The web turns this into an "under load"
// state and the per-message delivery note reads it: a message that has not
// echoed while the loop was frozen 40s of the last 60s is delayed by the
// daemon, not lost by the session, and must not prompt a kill & restart.
// The attribution string travels through the heartbeat, the devices row and the
// web roster signature, which joins fields with "|" and rows with newlines. A
// stack summary carrying either character would corrupt that whole encoding, so
// the ledger is where they get stripped: one place, every consumer safe.
const FREEZE_TOP_MAX_CHARS = 120;
export class LoopFreezeLedger {
  private events: Array<{ at: number; ms: number; top: string }> = [];
  private bootTotalMs = 0;
  private bootTotalCount = 0;
  constructor(
    private readonly windowMs = 60_000,
    private readonly retentionMs = 60 * 60_000,
  ) {}
  record(ms: number, now = Date.now(), top = ""): void {
    this.events.push({ at: now, ms, top });
    this.bootTotalMs += ms;
    this.bootTotalCount += 1;
    this.prune(now);
  }
  /** Total ms the loop was blocked inside the trailing minute. */
  recentMs(now = Date.now()): number {
    this.prune(now);
    const cutoff = now - this.windowMs;
    return this.events.reduce(
      (sum, e) => (e.at >= cutoff ? sum + e.ms : sum),
      0,
    );
  }
  summary(now = Date.now()): LoopFreezeSummary {
    this.prune(now);
    const minuteCutoff = now - this.windowMs;
    let recent = 0;
    let hourMs = 0;
    let hourMaxMs = 0;
    let worstTop = "";
    for (const e of this.events) {
      if (e.at >= minuteCutoff) recent += e.ms;
      hourMs += e.ms;
      // The worst freeze in the hour, not the newest: the biggest one is the
      // one worth acting on, and a newer 6s blip would otherwise hide it.
      if (e.ms >= hourMaxMs) {
        hourMaxMs = e.ms;
        worstTop = e.top;
      }
    }
    return {
      recentMs: recent,
      hourMs,
      hourCount: this.events.length,
      hourMaxMs,
      bootMs: this.bootTotalMs,
      bootCount: this.bootTotalCount,
      top: sanitizeFreezeTop(worstTop),
    };
  }
  private prune(now: number): void {
    const cutoff = now - this.retentionMs;
    while (this.events.length && this.events[0].at < cutoff)
      this.events.shift();
  }
}

function sanitizeFreezeTop(raw: string): string {
  return (raw || "")
    .replace(/[|\r\n]+/g, " ")
    .trim()
    .slice(0, FREEZE_TOP_MAX_CHARS);
}
const loopFreezes = new LoopFreezeLedger();
const daemonStartedAt = Date.now();
// The boot pacing plan (bootPacing.ts). Normal until main() has read the hang
// marker, the crash counter and host pressure; a heartbeat before that reports
// normal, which is also what a boot with no trouble signal gets.
let bootPacing: BootPacingPlan = planBootPacing({});
/** The plan for work that repeats past boot: the boot plan inside its hold,
 * the normal bounds after. One-shot boot steps read `bootPacing` directly. */
const bootPacingNow = (): BootPacingPlan =>
  bootPacingAfter(bootPacing, Date.now() - daemonStartedAt);

// A probe tick that lands minutes late with almost no CPU burned is the machine
// having been asleep, not the loop being pinned: a closed lid yields a 15-minute
// gap with ~6ms of CPU, while a loop genuinely blocked on a busy disk still
// accrues tens of ms per second churning between syscalls (the 42s walk freeze
// of 2026-09-02 burned 928ms). Counting a suspend as a freeze lit "daemon under
// load" for a minute after every wake, about 30 times a day on a laptop, over a
// daemon that was doing nothing wrong.
// The floor is SUSPEND_GAP_MIN_MS, the same one the tick monitor uses.
export const SUSPEND_CPU_RATE = 0.005;
export function isSuspendGap(lateMs: number, cpuMs: number): boolean {
  return lateMs >= SUSPEND_GAP_MIN_MS && cpuMs < lateMs * SUSPEND_CPU_RATE;
}

export function classifyLoopGap(
  wallLateMs: number,
  monoLateMs: number,
  _cpuMs: number,
): { kind: "freeze" | "suspend"; freezeMs: number } {
  const blockedMs = Math.max(0, Math.min(wallLateMs, monoLateMs));
  return blockedMs < LOOP_FREEZE_REPORT_MS
    ? { kind: "suspend", freezeMs: 0 }
    : { kind: "freeze", freezeMs: blockedMs };
}

export function summarizeSamplingTraces(raw: unknown, top = 5): string {
  let parsed: any = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return "";
    }
  }
  const traces: any[] = Array.isArray(parsed?.traces) ? parsed.traces : [];
  if (traces.length === 0) return "";
  const counts = new Map<string, number>();
  for (const t of traces) {
    const seen = new Set<string>();
    for (const f of t?.frames ?? []) {
      const name = f?.name || "(anonymous)";
      const url =
        typeof f?.sourceURL === "string"
          ? f.sourceURL.split("/").slice(-1)[0]
          : "";
      const key = url ? `${name}@${url}:${f?.line ?? "?"}` : name;
      if (seen.has(key)) continue;
      seen.add(key);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, top)
    .map(([key, n]) => `${key} ${Math.round((n / traces.length) * 100)}%`)
    .join(", ");
}

function startLoopFreezeProbe(): NodeJS.Timeout {
  // One sink for both sync spawns and sync filesystem work (slowSync.ts).
  setSlowSyncSink((message) => log(message));
  // A hang the PREVIOUS daemon measured outlives the process that suffered it:
  // consume the marker here, at the one place that understands it, and park it
  // in the state file so `cast health` and `cast doctor` can report the stall
  // even when the daemon that hung was killed and never spoke again.
  try {
    const priorHang = consumeHangMarker(CONFIG_DIR);
    if (priorHang) {
      log(
        `[HANG-MARKER] previous daemon (pid ${priorHang.pid}) was silent for ` +
          `${Math.round(priorHang.unresponsive_ms / 1000)}s; ` +
          `${priorHang.self_recovered ? "loop resumed on its own" : "loop never resumed"}` +
          `${priorHang.hot_stacks ? `; hot stacks: ${priorHang.hot_stacks}` : ""}`,
      );
      saveDaemonState({ lastHang: priorHang });
    }
  } catch {}
  // JSC's sampling profiler runs on its own thread, so it keeps collecting JS
  // stacks even while the event loop is pinned — exactly the window nothing
  // else can observe. Draining the buffer every tick keeps it bounded; when a
  // tick arrives late, the drained traces cover the freeze and name the code.
  let drainTraces: (() => unknown) | null = null;
  // darwin only: startSamplingProfiler SEGFAULTS bun on Linux (verified on
  // 1.3.14 and 1.4.0, x64 — a native crash the try/catch cannot contain, which
  // killed the remote daemon 300ms into every boot). The freeze probe below
  // still runs without it; it just cannot name the code that pinned the loop.
  if (process.platform === "darwin") {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const jsc = require("bun:jsc");
      jsc.startSamplingProfiler(process.env.TMPDIR || "/tmp");
      drainTraces = () => jsc.samplingProfilerStackTraces();
      drainTraces(); // discard everything sampled before the probe started
    } catch {}
  }
  let lastProbe = Date.now();
  // Monotonic twin of lastProbe. performance.now() is frozen while the machine
  // is suspended, so comparing the two clocks tells a sleep from a freeze
  // without depending on the CPU counter (see classifyLoopGap).
  let lastProbeMono = performance.now();
  let lastCpu = process.cpuUsage();
  // Snapshot of lastLogLine at the previous tick: the newest line written
  // before the loop stopped ticking. (Reading lastLogLine at report time would
  // name whatever logged first AFTER the freeze — the wrong side of it.)
  let logAtLastProbe = lastLogLine;
  // The marker for a hang this daemon is living through. Written the moment the
  // probe measures HANG_MARKER_THRESHOLD_MS of silence and rewritten only after
  // the loop has ticked normally for HANG_SELF_RECOVERED_AFTER_MS — a daemon
  // that resumes for one tick and re-wedges (or is SIGKILLed by the watchdog in
  // that window) leaves the marker saying it never recovered, which is exactly
  // the case the kill was aimed at.
  const hangRecorder = createHangRecorder({
    write: (marker) => writeHangMarker(marker, CONFIG_DIR),
  });
  const t = setInterval(() => {
    const now = Date.now();
    const nowMono = performance.now();
    const late = now - lastProbe - LOOP_FREEZE_PROBE_INTERVAL_MS;
    const monoLate = nowMono - lastProbeMono - LOOP_FREEZE_PROBE_INTERVAL_MS;
    const cpu = process.cpuUsage(lastCpu);
    lastProbe = now;
    lastProbeMono = nowMono;
    lastCpu = process.cpuUsage();
    let traces: unknown = null;
    try {
      traces = drainTraces?.();
    } catch {}
    if (late >= LOOP_FREEZE_REPORT_MS) {
      const cpuMs = Math.round((cpu.user + cpu.system) / 1000);
      const hot = summarizeSamplingTraces(traces);
      const verdict = classifyLoopGap(late, monoLate, cpuMs);
      const suspend = verdict.kind === "suspend";
      if (!suspend) loopFreezes.record(verdict.freezeMs, now, hot);
      const reported = suspend ? late : verdict.freezeMs;
      log(
        `[LOOP-FREEZE] event loop blocked ${Math.round(reported / 1000)}s (${cpuMs}ms CPU during the freeze${suspend ? `; machine was suspended, not counted as load (wall ${Math.round(late / 1000)}s, loop ${Math.round(Math.max(0, monoLate) / 1000)}s)` : ""}); ` +
          `last log before it: ${logAtLastProbe}${hot ? `; hot stacks: ${hot}` : ""}`,
      );
      // Everything here rests on performance.now() stopping while the machine
      // is suspended. If it does not, a dark wake reaches this branch as an
      // ordinary freeze and inflates the hour budget straight into the alert,
      // and the line above would never say so: only the suspend branch prints
      // the two clocks. So the freeze branch prints them too, on its own line
      // so the parser in bench/logReport.ts keeps matching the line above byte
      // for byte. Two numbers far apart prove the assumption holds; two numbers
      // that track each other through a laptop sleep disprove it.
      if (!suspend) {
        log(
          `[LOOP-FREEZE-CLOCKS] wall ${Math.round(late)}ms, loop ${Math.round(Math.max(0, monoLate))}ms, cpu ${cpuMs}ms`,
        );
        // A freeze long enough to matter to the watchdog leaves a file behind:
        // the log line above dies with the log, and a daemon killed inside the
        // stall never reports anything at all (daemonMarkers.ts).
        if (hangRecorder.observeFreeze(verdict.freezeMs, now, hot)) {
          log(
            `[HANG-MARKER] recorded ${Math.round(verdict.freezeMs / 1000)}s of loop silence for the next boot`,
          );
        }
      }
    } else {
      hangRecorder.observeHealthyTick(now);
    }
    logAtLastProbe = lastLogLine;
  }, LOOP_FREEZE_PROBE_INTERVAL_MS);
  t.unref?.();
  return t;
}

function startEventLoopMonitor(): NodeJS.Timeout {
  let lastTickTime = Date.now();
  // Monotonic twin of lastTickTime: it stops while the machine is suspended, so
  // the pair tells a wake from a freeze (see classifyTickGap).
  let lastTickMono = performance.now();
  let lastTickCpu = process.cpuUsage();
  startLoopFreezeProbe();

  return setInterval(() => {
    const now = Date.now();
    const nowMono = performance.now();
    const elapsed = now - lastTickTime;
    const monoElapsed = nowMono - lastTickMono;
    lastTickTime = now;
    lastTickMono = nowMono;
    const cpuDelta = process.cpuUsage(lastTickCpu);
    lastTickCpu = process.cpuUsage();

    saveDaemonState({
      lastHeartbeatTick: now,
      loopFreeze: { ...loopFreezes.summary(now), at: now },
      fleetCounts: countTrackedFleet(
        managedHeartbeatSessions,
        hibernatedSessions,
        now,
      ),
    });
    lastEventLoopTick = now;
    lastEventLoopTickMono = performance.now();

    if (elapsed > EVENT_LOOP_LAG_THRESHOLD_MS) {
      // Only a genuine suspend gets recovery. A busy stall means the loop was
      // pinned by our own synchronous work; firing the recovery sweep here is what
      // used to turn one stall into a self-sustaining freeze loop (see
      // classifyTickGap). The watcher never died during a stall — the process was
      // running the whole time — so there is nothing to recover.
      const cpuMs = (cpuDelta.user + cpuDelta.system) / 1000;
      // Two independent questions. A pure stall (both clocks agree) gets no
      // recovery: the watcher never died, the process was running the whole
      // time, and the sweep recovery fires is itself the kind of work that pins
      // the loop. A window that also holds a suspend gets recovery whatever the
      // stall verdict says, because the FSEvents stream really can go silent
      // across a sleep and only the sweep brings it back.
      const { stalled, recover } = classifyTickWindow(
        elapsed,
        cpuMs,
        monoElapsed,
      );
      if (stalled) {
        logLifecycle(
          "event_loop_stall",
          `Event loop pinned for ${Math.round(Math.min(elapsed, monoElapsed) / 1000)}s of loop time (${Math.round(elapsed / 1000)}s wall, ${Math.round(cpuMs / 1000)}s CPU)${recover ? "" : ", skipping wake recovery"}`,
        );
      }
      if (!recover) return;
      logLifecycle(
        "wake_detected",
        `System was suspended for ${Math.round(elapsed / 1000)}s, recovering`,
      );
      // Re-arm to `now` so the watchdog's 60-min idle path doesn't also fire a
      // redundant restart in the gap before recovery completes. We no longer rely
      // on that path as the safety net: the watcher's FSEvents stream can go silent
      // across a sleep WITHOUT erroring, and a frequently-woken laptop never
      // accumulates a continuous idle hour for the watchdog to notice. Instead drive
      // recovery directly — restart the watcher and sweep for unsynced files. The
      // handler re-arms lastWatcherEventTime again after a successful restart. Null
      // only during early boot, before config/caches/watcher are wired.
      lastWatcherEventTime = now;
      wakeRecoveryHandler?.();
    }
  }, EVENT_LOOP_CHECK_INTERVAL_MS);
}

function startVersionChecker(syncService: SyncService): NodeJS.Timeout {
  checkForForcedUpdate(syncService);
  maybeUpdateDesktopApp(syncService);

  return setInterval(() => {
    checkForForcedUpdate(syncService);
    maybeUpdateDesktopApp(syncService);
  }, VERSION_CHECK_INTERVAL_MS);
}

// Out-of-band updater for the Codecast desktop app: Squirrel.Mac's in-app
// auto-update is wedged on macOS 26 (launchd never runs its ShipIt helper), so
// the daemon — which updates over a Squirrel-independent channel — finishes the
// job. Gated on config (opt-out) and guarded against disrupting a running app.
function maybeUpdateDesktopApp(syncService: SyncService): void {
  const config = readConfig();
  if (config?.desktop_auto_update === false) return;
  // Pull the server-pinned floor: when the installed app is below it,
  // checkForDesktopUpdate applies even while the app is running so always-open
  // clients converge (the routine, unpinned path only swaps when the app is
  // closed). Mirrors checkForForcedUpdate's min_cli_version handling.
  void (async () => {
    let minVersion: string | null = null;
    try {
      minVersion = await syncService.getMinDesktopVersion();
    } catch {}
    const { checkForDesktopUpdate } = await import("./desktopUpdate.js");
    await checkForDesktopUpdate((msg) => log(msg), {
      minVersion,
      warn: (msg) => logWarn(msg),
    });
  })().catch(() => {});
}

async function logHealthReport(
  retryQueue: RetryQueue,
  config: Config,
): Promise<void> {
  const claudeProjectsDir = path.join(
    process.env.HOME || "",
    ".claude",
    "projects",
  );
  const unsyncedFiles = await findUnsyncedFilesAsync(
    claudeProjectsDir,
    undefined,
    (filePath, observation) =>
      isTranscriptFileInSyncScope(filePath, config, observation?.cwd),
    watchDirFilter,
    { dirs: "claudeWatch", files: "jsonl" },
  );
  const droppedCount = retryQueue.getDroppedOperationCount();
  const queueSize = retryQueue.getLogicalQueueSize();

  if (unsyncedFiles.length > 0 || droppedCount > 0 || queueSize > 10) {
    logWarn(
      `Health: ${unsyncedFiles.length} pending files, ${droppedCount} dropped ops, ${queueSize} in retry queue`,
    );
  }
  for (const line of stuckTranscriptLines(unsyncedFiles, Date.now()))
    logWarn(line.message, line.sessionId);
}

const STUCK_TRANSCRIPT_REPORT_MS = 10 * 60_000;
const STUCK_TRANSCRIPT_REPORT_MAX = 5;

/** One line per transcript the hourly count calls pending for longer than
 *  ten minutes: which session, since when, and the last reason its pass
 *  failed. The count alone ("1 pending files" three hours running, 2026-11-05)
 *  left nothing to tell a slow file from a wedged one. */
export function stuckTranscriptLines(
  files: string[],
  now: number,
  record: (
    file: string,
  ) => Pick<
    SyncRecord,
    "lastSyncedAt" | "lastSyncedPosition"
  > | null = getSyncRecord,
  failures: ReadonlyMap<
    string,
    { at: number; reason: string }
  > = transcriptLastFailure,
): Array<{ sessionId: string; message: string }> {
  const lines: Array<{ sessionId: string; message: string }> = [];
  for (const file of files) {
    const rec = record(file);
    if (
      !rec?.lastSyncedAt ||
      now - rec.lastSyncedAt < STUCK_TRANSCRIPT_REPORT_MS
    )
      continue;
    const sessionId = path.basename(file, ".jsonl");
    const failure = failures.get(sessionId);
    const why = failure
      ? `last failure ${new Date(failure.at).toISOString()}: ${failure.reason}`
      : "no pass failure recorded";
    lines.push({
      sessionId,
      message: `Sync stuck: session ${sessionId} unsynced since ${new Date(rec.lastSyncedAt).toISOString()} at byte ${rec.lastSyncedPosition}; ${why}`,
    });
    if (lines.length >= STUCK_TRANSCRIPT_REPORT_MAX) break;
  }
  return lines;
}

function startReconciliation(
  syncService: SyncService,
  retryQueue: RetryQueue,
  conversationCache: ConversationCache,
  config: Config,
): NodeJS.Timeout {
  log("Reconciliation scheduler started (runs every hour)");

  const pass = async (label: string) => {
    try {
      await logHealthReport(retryQueue, config);
      const result = await performReconciliation(
        syncService,
        (msg, level) => log(msg, level || "info"),
        conversationCache,
        50,
        config,
      );
      if (result.discrepancies.length === 0) return;
      logWarn(
        `Reconciliation found ${result.discrepancies.length} discrepancies`,
      );
      // Auto-repair by resetting positions
      const repaired = await repairDiscrepancies(result.discrepancies, log);
      log(`Reconciliation: Reset ${repaired} sessions for re-sync`);
      // repairDiscrepancies only rewinds positions; the byte-push is normally
      // watcher-driven, so a silent post-sleep watcher would leave the reset files
      // sitting unsynced. Drive the sweep directly: this is what makes reconciliation
      // a real watcher-independent backstop rather than one that also waits on the watcher.
      if (repaired > 0) await pushUnsyncedFilesHandler?.("Reconciliation");
    } catch (err) {
      logError(
        `${label} failed`,
        err instanceof Error ? err : new Error(String(err)),
      );
    }
  };

  // The first pass waits five minutes, so the daemon settles first.
  setTimeout(() => void pass("Initial reconciliation"), 5 * 60 * 1000);
  return setInterval(() => {
    if (readDaemonState()?.authExpired) return;
    void pass("Reconciliation");
  }, RECONCILIATION_INTERVAL_MS);
}

// Tier 3 warm pool. Opt-in via config.warm_pool_size (default 0 = off). Re-resumes
// the N most-recently-active sessions whose agent has died, so a follow-up lands on a
// live agent instead of a cold boot. Reuses autoResumeSession in resume-only mode
// (empty content) — and autoResumeSession self-guards against duplicating a live
// agent, so a stale aliveness read here can only cost a cheap no-op, never a double
// spawn. Bounded by cap and a short recency window; runs at the end of the watchdog
// tick, after stale status files are reaped, so just-completed sessions are excluded.
const WARM_POOL_RECENCY_WINDOW_MS = 15 * 60 * 1000;

/**
 * Every hook status record on disk, read off the loop. The watchdog's stale
 * sweep, the warm pool and the hourly cleanup all iterate this directory; a
 * sync readdir plus a read per file held the loop once per pass with a few
 * hundred live sessions. A corrupt record reports `data: null`; a file that
 * vanished between the listing and the read is skipped. `dir` is a parameter
 * because AGENT_STATUS_DIR is fixed from HOME at import, so tests pass a temp dir.
 */
/**
 * The statusline script's per-session stamps (statuslineHook.ts). They used to
 * live in $TMPDIR, where the system swept them; under ~/.codecast nothing does,
 * and a machine that runs agents all day would otherwise keep one tiny file per
 * session forever. Dropping a live session's stamp costs it one re-render, so
 * the same one-hour cutoff as the status files above is safe.
 */
export async function sweepStatusLineStamps(cutoff: number): Promise<void> {
  const dir = path.join(defaultConfigDir(), STATUSLINE_STAMP_DIR);
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return;
  }
  await runBounded(
    names,
    16,
    async (name) => {
      const filePath = path.join(dir, name);
      try {
        const st = await fs.promises.lstat(filePath);
        if (!st.isFile() || st.mtimeMs >= cutoff) return;
        await fs.promises.unlink(filePath);
      } catch {
        // A stamp that vanished under us, or one we cannot read, is not our
        // problem: the script rewrites its own on the next render.
      }
    },
    "Statusline stamp sweep",
  );
}

export async function readAgentStatusFiles(dir = AGENT_STATUS_DIR): Promise<
  Array<{
    sessionId: string;
    filePath: string;
    mtimeMs: number;
    data: HookStatusData | null;
  }>
> {
  let names: string[];
  try {
    names = (await fs.promises.readdir(dir)).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  const out: Array<{
    sessionId: string;
    filePath: string;
    mtimeMs: number;
    data: HookStatusData | null;
  }> = [];
  await runBounded(
    names,
    16,
    async (name) => {
      const filePath = path.join(dir, name);
      let mtimeMs: number;
      let raw: string;
      try {
        mtimeMs = (await fs.promises.stat(filePath)).mtimeMs;
        raw = await fs.promises.readFile(filePath, "utf-8");
      } catch {
        return;
      }
      let data: HookStatusData | null = null;
      try {
        data = normalizeHookStatus(JSON.parse(raw) as HookStatusWire);
      } catch {
        data = null;
      }
      out.push({
        sessionId: path.basename(name, ".json"),
        filePath,
        mtimeMs,
        data,
      });
    },
    "Agent status read",
  );
  return out;
}

async function prewarmRecentlyActiveSessions(
  deps: WatchdogDependencies,
): Promise<void> {
  const cap = deps.config.warm_pool_size ?? 0;
  if (cap <= 0) return;
  if (!governor.admit("warm_pool")) return;
  if (!hasTmux()) return;

  const now = Date.now();
  // Cheap prefilter (status + recency + has conversation) so the expensive aliveness
  // probe runs on a handful of sessions, not all of them.
  const prefiltered: Array<{
    sessionId: string;
    convId: string;
    status: string;
    tsMs: number;
  }> = [];
  for (const { sessionId, data } of await readAgentStatusFiles()) {
    if (!data?.ts) continue;
    const tsMs = data.ts * 1000;
    if (now - tsMs > WARM_POOL_RECENCY_WINDOW_MS) continue;
    if (!WARM_POOL_ACTIVE_STATUSES.has(data.status)) continue;
    // A session that died mid-turn is its turn claim's to bring back with a
    // continue; an empty warm resume would land it idle and lose the turn.
    if (turnClaims().get(sessionId)) continue;
    const convId = deps.conversationCache[sessionId];
    if (!convId) continue;
    prefiltered.push({ sessionId, convId, status: data.status, tsMs });
  }
  if (prefiltered.length === 0) return;

  const candidates: WarmCandidate[] = [];
  for (const p of prefiltered) {
    let agentAlive = false;
    try {
      const live = await resolveLiveTmuxTarget(p.convId, p.sessionId, "claude");
      agentAlive = !!live.tmuxTarget;
    } catch {}
    candidates.push({
      sessionId: p.sessionId,
      status: p.status,
      tsMs: p.tsMs,
      agentAlive,
      fatal: resumeFatalReasons.has(p.sessionId),
    });
  }

  const toWarm = selectSessionsToWarm(candidates, now, {
    recencyWindowMs: WARM_POOL_RECENCY_WINDOW_MS,
    cap,
  });
  const aliveCount = candidates.filter((c) => c.agentAlive).length;
  log(
    `Warm pool: evaluated ${candidates.length} recent active session(s) — ${aliveCount} already warm, ${candidates.length - aliveCount} dead, warming ${toWarm.length} (cap=${cap})`,
  );
  if (toWarm.length === 0) return;
  log(
    `Warm pool: re-warming session(s) with dead agents: ${toWarm.map((s) => s.slice(0, 8)).join(", ")}`,
  );
  for (const sessionId of toWarm) {
    const convId = deps.conversationCache[sessionId];
    try {
      // Empty content = resume-only: spin up the agent, inject nothing.
      const ok = await autoResumeSession(
        sessionId,
        deps.titleCache,
        undefined,
        convId,
      );
      log(
        `Warm pool: ${ok ? "re-warmed" : "failed to re-warm"} session ${sessionId.slice(0, 8)}`,
      );
    } catch (err) {
      log(
        `Warm pool: error re-warming ${sessionId.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

// What the stale-status watchdog knows about a session whose status file has
// gone quiet. The watchdog's job is to catch sessions that ended without a
// SessionEnd hook, using idle time as a proxy for "the agent died". But a live
// agent simply waiting for the user's next prompt is indistinguishable from a
// dead one by time alone — so a found process is `live` and ends it there.
// Marking a live, idle-waiting session completed flips its conversation to
// "stopped" in the UI and stops the web from streaming the next turn until a
// manual reload (root cause of "tmux messages didn't sync to the web UI" after
// an idle gap).
//
// With no process found, the age is the evidence: below the threshold nothing
// has been established either way (`unverifiable`), past it this device's own
// process table is the positive absence that `exited` requires. A status
// written before this machine booted needs no age: the boot ended its
// process. Waiting out the threshold after a restart held every hand that
// died with the machine for 30 minutes before the watchdog even looked
// (ct-59998's Implement hand, 2026-10-16).
//
// `hasLiveAgentProcess` must come from a probe that COMPLETED — a probe that
// threw answers nothing, and feeding its failure in here as `false` would let a
// broken `ps` read reap a live session. Callers hold a probe rather than a
// boolean: use `staleSessionVerdictFromProbe` below, which is the only route the
// watchdog takes.
// How long a session must be silent before a process lookup that finds nothing is believed.
const WATCHDOG_ACTIVE_STALE_MS = 30 * 60 * 1000;
const WATCHDOG_IDLE_STALE_MS = 10 * 60 * 1000;

// The watchdog's time rule for a pane: a process lookup that finds nothing is
// believed only once the status is older than its staleness bound, or was
// written before this boot. A lookup can miss a live agent; time cannot.
function paneStaleEnough(
  status: string | undefined,
  ageMs: number,
  predatesBoot: boolean,
  bounds: { idleStaleMs?: number; activeStaleMs?: number } = {},
): boolean {
  if (predatesBoot) return true;
  const idle = status === "idle" || status === "stopped";
  return (
    ageMs >=
    (idle
      ? (bounds.idleStaleMs ?? WATCHDOG_IDLE_STALE_MS)
      : (bounds.activeStaleMs ?? WATCHDOG_ACTIVE_STALE_MS))
  );
}

export function staleSessionLivenessVerdict(args: {
  status: string | undefined;
  ageMs: number;
  hasLiveAgentProcess: boolean;
  idleStaleMs?: number;
  activeStaleMs?: number;
  /** The status was written before this machine last booted. */
  predatesBoot?: boolean;
}): LivenessVerdict {
  if (args.hasLiveAgentProcess) return "live";
  return paneStaleEnough(args.status, args.ageMs, !!args.predatesBoot, args)
    ? "exited"
    : "unverifiable";
}

// The watchdog's teardown gate, kept as its own name because that is what the
// caller and its regression suite ask.
export function shouldMarkSessionCompleted(args: {
  status: string | undefined;
  ageMs: number;
  hasLiveAgentProcess: boolean;
  idleStaleMs?: number;
  activeStaleMs?: number;
  predatesBoot?: boolean;
}): boolean {
  return authorizesTeardown(staleSessionLivenessVerdict(args));
}

// The same verdict, taken from a probe that may FAIL rather than from a boolean.
//
// This is the seam the boolean cannot express: `hasLiveAgentProcess: false` says
// "the process table answered, and nothing is there", and a probe that threw says
// nothing at all. Collapsing the two hands a broken `ps` read the same authority
// as a completed search, which is how a live session gets stamped completed —
// the failure the whole verdict vocabulary exists to prevent. So the throw
// becomes `unverifiable` here, the sweep leaves that session alone, and the next
// tick five minutes later asks again (ct-49557).
export function staleSessionVerdictFromProbe(
  args: {
    status: string | undefined;
    ageMs: number;
    idleStaleMs?: number;
    activeStaleMs?: number;
    predatesBoot?: boolean;
  },
  probeAgentProcess: () => Promise<unknown>,
): Promise<LivenessVerdict> {
  return verdictFromProbe(async () =>
    staleSessionLivenessVerdict({
      ...args,
      hasLiveAgentProcess: !!(await probeAgentProcess()),
    }),
  );
}

// When this machine last booted. A status file older than this outlived its process.
const MACHINE_BOOTED_AT = Date.now() - os.uptime() * 1000;

const REVIVE_LEDGER_FILE =
  process.env.NODE_ENV === "test"
    ? path.join(process.env.TMPDIR || "/tmp", "codecast-test-revives.json")
    : path.join(CONFIG_DIR, "revives.json");

// The status files in the order a pass works them: station hands of workflow
// runs first among those it may revive (midWorkRevive.stationHandsFirst), so
// the per-pass cap never holds a run's hand behind interactive sessions.
async function stationHandsFirstForRevive<
  T extends { sessionId: string; data: HookStatusData | null },
>(files: T[], now: number): Promise<T[]> {
  const stations = await stationHandSessions(
    files
      .filter((f) => REVIVE_CANDIDATE_STATUSES.has(f.data?.status ?? ""))
      .map((f) => f.sessionId),
    now,
  );
  return stationHandsFirst(files, (f) => stations.has(f.sessionId));
}

// Which of these sessions are the hands of a workflow run's station, read from each transcript's opening.
async function stationHandSessions(
  sessionIds: string[],
  now: number,
): Promise<Set<string>> {
  const stations = new Set<string>();
  await runBounded(sessionIds, 8, async (sessionId) => {
    const transcript = findReapTranscript(sessionId, now);
    if (!transcript) return;
    const handle = await fs.promises.open(transcript.path, "r");
    try {
      const head = Buffer.alloc(65_536);
      const { bytesRead } = await handle.read(head, 0, head.length, 0);
      if (isStationHandOpening(head.subarray(0, bytesRead).toString("utf-8")))
        stations.add(sessionId);
    } finally {
      await handle.close();
    }
  });
  return stations;
}

// Turn claims (turnClaims.ts, docs/architecture/turn-claims.md): which
// sessions on this machine are mid-turn. The ledger survives a daemon restart
// and a reboot; the recovery pass continues each claimed session whose agent
// process is gone, once per attempt, and stops at the cap with a visible reason.
const TURN_CLAIMS_FILE =
  process.env.NODE_ENV === "test"
    ? path.join(
        process.env.TMPDIR || "/tmp",
        `codecast-test-turn-claims-${process.pid}.json`,
      )
    : path.join(CONFIG_DIR, "turn-claims.json");
let turnClaimLedger: TurnClaimLedger | null = null;
function turnClaims(): TurnClaimLedger {
  return (turnClaimLedger ??= new TurnClaimLedger(
    TURN_CLAIMS_FILE,
    Date.now,
    (continueId) => {
      // A claim that ended, or an attempt superseded: its continue must not arrive later as a stray restart notice.
      syncServiceRef?.cancelPendingMessage(continueId).catch(() => {});
    },
  ));
}
let turnClaimRecovery: TurnClaimRecovery | null = null;
// Sessions whose pane this daemon saw disappear (handleDeadSession): an
// observed exit, so the pane time rule does not apply. Cleared by the
// session's next status.
const observedDeadPanes = new Set<string>();

// Opened by the boot pass, once the spool replay and the SDK reattach are done:
// a pass before then would read claims whose Stop is still in the spool.
let turnClaimBootDone = false;

function requestTurnClaimRecovery(): Promise<void> {
  if (
    !turnClaimBootDone ||
    isInWakeGrace() ||
    isSyncPaused() ||
    readDaemonState()?.authExpired
  )
    return Promise.resolve();
  return turnClaimRecovery?.request() ?? Promise.resolve();
}

function forgetStatusFile(sessionId: string): void {
  if (isSafeStatusSessionId(sessionId))
    void fs.promises
      .unlink(path.join(AGENT_STATUS_DIR, `${sessionId}.json`))
      .catch(() => {});
}

function makeTurnClaimRecovery(syncService: SyncService): TurnClaimRecovery {
  return new TurnClaimRecovery({
    ledger: turnClaims(),
    now: () => Date.now(),
    log: (line) => log(line),
    admit: (claim) =>
      admitRevive(
        claim.sessionId,
        `[turn-claims] resume of ${claim.sessionId.slice(0, 8)}`,
      ),
    order: async (claims) => {
      const stations = await stationHandSessions(
        claims.map((c) => c.sessionId),
        Date.now(),
      );
      return stationHandsFirst(claims, (c) => stations.has(c.sessionId));
    },
    inspect: async (claim) => {
      const { sessionId, conversationId, claimedAt } = claim;
      const now = Date.now();
      const sdk = !!claudeSdkBackend?.owns(conversationId);
      const statusAt = Math.max(
        claimedAt,
        (lastHookStatus.get(sessionId)?.ts ?? 0) * 1000,
      );
      const recentResumes = recentRevives(
        priorRevives(REVIVE_LEDGER_FILE, conversationId),
        now,
      );
      // Is the claim's continue still queued, or did a person cancel it? Asked
      // up front while the resume has not reported back (it decides whether the
      // attempt is still in flight), and otherwise only once the process is gone.
      // Stalled (failed, undeliverable): delivery gave up on a session that
      // never came up, so the attempt is spent like one that landed.
      const askContinue = (): Promise<ClaimFacts["continueState"]> =>
        claim.continueId && !claim.continuedAt
          ? pendingMessageOutcome(syncService, claim.continueId).catch(
              () => "unknown" as const,
            )
          : Promise.resolve("unknown");
      let continueState = awaitingResume(claim)
        ? await askContinue()
        : "unknown";
      const unknown = {
        ownedElsewhere: false,
        lifecycle: undefined,
        interruptedByUser: false,
        limitParked: false,
        lastLifeAt: statusAt,
        recentRevives: recentResumes,
        continueState,
      };
      // Delivery is bringing the session back right now (a person's message, a
      // restart): whatever it starts reports its own statuses.
      if (resumeInFlight.has(sessionId) || restartingSessionIds.has(sessionId))
        return { ...unknown, liveness: "unverifiable" as const };
      // Inside the pane's time rule the answer cannot be "exited", so nothing is probed or looked up.
      if (
        !sdk &&
        !paneStaleEnough(
          "working",
          now - statusAt,
          statusAt < MACHINE_BOOTED_AT || observedDeadPanes.has(sessionId),
        )
      )
        return { ...unknown, liveness: "unverifiable" as const };
      // The process first: it answers most passes (a live pane mid-turn) with
      // no server lookup at all.
      const transcript = findReapTranscript(sessionId, now);
      const lastLifeAt = Math.max(
        statusAt,
        transcript ? await lastSignOfLifeMs(transcript.path) : 0,
      );
      // An SDK host's pid is definitive.
      const liveness = sdk
        ? await claudeSdkBackend!.hostVerdict(conversationId)
        : await staleSessionVerdictFromProbe(
            {
              status: "working",
              ageMs: now - lastLifeAt,
              predatesBoot:
                lastLifeAt < MACHINE_BOOTED_AT ||
                observedDeadPanes.has(sessionId),
            },
            () =>
              findSessionProcess(sessionId, detectSessionAgentType(sessionId)),
          );
      if (!authorizesTeardown(liveness))
        return { ...unknown, liveness, lastLifeAt };
      if (!awaitingResume(claim)) continueState = await askContinue();
      const facts = await deadSessionFacts(
        syncService,
        sessionId,
        conversationId,
        now,
        { lastLifeAt },
      );
      const ownedElsewhere = await syncService
        .getConversationOwnerInfo(conversationId, { strict: true })
        .then(
          (info) => ownedByAnotherDevice(info),
          () => null,
        );
      // The claim's own continue keeps the flag set while it is stalled, and
      // the flag cannot say whose message it is; then continueState judges.
      // Any other time a pending message is someone else's, and holds.
      return {
        ...facts,
        liveness,
        ownedElsewhere,
        lastLifeAt,
        recentRevives: recentResumes,
        continueState,
        messagePending:
          !!facts.lifecycle?.hasPendingMessages &&
          !(claim.continueId && continueState === "stalled"),
      };
    },
    // Numbered by claim and attempt: the server dedupes a client id within the minute.
    resume: (claim) =>
      queueRevive(
        syncService,
        claim.conversationId,
        Date.now(),
        `${Math.floor(claim.claimedAt / 1000)}a${claim.attempts}`,
      ),
    settle: (claim: TurnClaim, reason) => {
      // A moved session runs elsewhere, and an SDK host reported its own stop.
      if (reason === "moved" || claudeSdkBackend?.owns(claim.conversationId))
        return forgetStatusFile(claim.sessionId);
      markDeadSessionCompleted(
        syncService,
        claim.conversationId,
        claim.sessionId,
        `turn claim of ${claim.sessionId.slice(0, 8)} conv=${claim.conversationId.slice(0, 12)} released (${reason})`,
      );
    },
    // The ledger withdraws a continue still queued (turnClaims' withdraw), so it cannot resume the session behind this message.
    fail: (claim, message) => {
      forgetStatusFile(claim.sessionId);
      syncService
        .setSessionError(claim.conversationId, message)
        .catch(logConvexFailure);
      sendAgentStatus(
        syncService,
        claim.conversationId,
        claim.sessionId,
        "stopped",
      );
    },
  });
}

// What both revive paths read about a session whose process is gone: whether
// the person still holds it, and its transcript's say (an interrupt, a usage
// limit, its last sign of life).
async function deadSessionFacts(
  syncService: SyncService,
  sessionId: string,
  convId: string,
  now: number,
  known: { lastLifeAt?: number } = {},
) {
  // null: no such conversation. undefined: the lookup failed.
  const lifecycle = await syncService
    .getConversationLifecycle(convId, sessionId, { strict: true })
    .catch(() => undefined);
  const transcript = findReapTranscript(sessionId, now);
  let tail = "";
  try {
    if (transcript) tail = readFileTailSync(transcript.path);
  } catch {}
  const apiError = tail ? jsonlTailApiError(tail) : null;
  return {
    lifecycle,
    transcript,
    interruptedByUser: !!tail && transcriptTailEndsInterrupted(tail),
    limitParked: apiError === "limit",
    turnFailed: apiError !== null && apiError !== "limit",
    // The last turn ended normally (a Stop the ledger never saw: a dropped post, a fenced hook).
    turnFinished:
      !!tail &&
      classifyTranscriptTail(tail, { skipLocalCommands: true }) === "idle",
    lastLifeAt:
      known.lastLifeAt ??
      (transcript ? await lastSignOfLifeMs(transcript.path) : 0),
  };
}

// Both revive paths: the load governor's say on one more resume now.
function admitRevive(sessionId: string, what: string): boolean {
  if (governor.admit("revive", sessionId)) return true;
  log(`${what} held: machine ${describeLoad()}`);
  return false;
}

// Both revive paths: count the revive in the shared budget, then queue the
// revive message (delivery resumes the session). Counted first, so a daemon
// that dies in between still spent it. The budget is per conversation: a
// resume that lands on a new session id must not start it over. Its message
// id; null when this machine's recovery is off.
async function queueRevive(
  syncService: SyncService,
  convId: string,
  now: number,
  attempt?: string,
): Promise<string | null> {
  recordRevive(REVIVE_LEDGER_FILE, convId, now);
  let id: string | null;
  try {
    id = await syncService.enqueueUserMessage(
      convId,
      REVIVE_MESSAGE,
      reviveClientId(convId, now, attempt),
    );
  } catch (err) {
    // A call that failed queued nothing we know of; the next try counts again.
    unrecordRevive(REVIVE_LEDGER_FILE, convId, now);
    throw err;
  }
  if (!id) unrecordRevive(REVIVE_LEDGER_FILE, convId, now);
  return id;
}

// A session whose process is gone and that nothing will bring back: completed, stopped, its status file gone.
function markDeadSessionCompleted(
  syncService: SyncService,
  convId: string,
  sessionId: string,
  why: string,
): void {
  log(`[COMPLETE] ${why}, marking completed`);
  syncService.markSessionCompleted(convId).catch(logConvexFailure);
  sendAgentStatus(syncService, convId, sessionId, "stopped");
  forgetStatusFile(sessionId);
}

// One revive attempt for a session the watchdog found dead mid-work: queue the
// revive message (delivery resumes the session), or say why not. "deferred"
// means try again next pass: this pass hit its cap, or the queue write failed.
async function reviveMidWorkSession(
  syncService: SyncService,
  sessionId: string,
  convId: string,
  status: string | undefined,
  ageMs: number,
  now: number,
  revivesThisPass: number,
): Promise<"revived" | "deferred" | "declined"> {
  const facts = await deadSessionFacts(syncService, sessionId, convId, now);
  if (facts.transcript) ageMs = Math.min(ageMs, now - facts.lastLifeAt);
  const prior = priorRevives(REVIVE_LEDGER_FILE, convId);
  const decision = midWorkReviveDecision({
    status,
    ageMs,
    lifecycle: facts.lifecycle,
    interruptedByUser: facts.interruptedByUser,
    limitParked: facts.limitParked,
    turnFailed: facts.turnFailed,
    // The process is gone, so every task its transcript still holds open died with it.
    wakeDiedWithProcess:
      status === "dormant" &&
      !!facts.transcript &&
      openBackgroundTasks(facts.transcript.path, sessionId).length > 0,
    priorRevives: prior,
    now,
  });
  const tag = `${status} session ${sessionId.slice(0, 8)} (${Math.round(ageMs / 60000)}min, no live process)`;
  if (!decision.revive) {
    log(`Watchdog: not reviving ${tag}: ${decision.reason}`);
    return "declined";
  }
  if (revivesThisPass >= REVIVE_MAX_PER_PASS) {
    log(
      `Watchdog: revive of ${tag} deferred to the next pass (${REVIVE_MAX_PER_PASS} this pass)`,
    );
    return "deferred";
  }
  if (!admitRevive(sessionId, `Watchdog: revive of ${tag}`)) return "deferred";
  try {
    if (!(await queueRevive(syncService, convId, now))) {
      log(`Watchdog: not reviving ${tag}: recovery is off on this machine`);
      return "declined";
    }
  } catch (err) {
    log(
      `Watchdog: revive of ${tag} failed to queue (${err instanceof Error ? err.message : String(err)}); retrying next pass`,
    );
    return "deferred";
  }
  log(
    `Watchdog: ${tag} died mid-work; revived (${prior.length + 1} in the budget window)`,
  );
  return "revived";
}

function startWatchdog(deps: WatchdogDependencies): NodeJS.Timeout {
  log("Watchdog started");
  // Sweep at boot (the previous daemon's orphans) and on every tick.
  reapOrphanedTmuxClients().catch(() => {});
  let watchdogRunning = false;
  let watchdogStartedAt = 0;
  const WATCHDOG_TIMEOUT_MS = 4 * 60 * 1000; // 4 minutes - must complete before next 5-min interval

  return setInterval(async () => {
    if (isInWakeGrace()) return;
    if (watchdogRunning) {
      const elapsed = Date.now() - watchdogStartedAt;
      if (elapsed > WATCHDOG_TIMEOUT_MS) {
        log(
          `[WARN] Watchdog stalled for ${Math.round(elapsed / 1000)}s, force-resetting`,
        );
        watchdogRunning = false;
      } else {
        return;
      }
    }
    watchdogRunning = true;
    watchdogStartedAt = Date.now();
    try {
      const state = readDaemonState();
      const now = Date.now();

      saveDaemonState({ lastWatchdogCheck: now });

      if (state?.authExpired) {
        return;
      }

      if (isSyncPaused()) {
        return;
      }

      // Validate process cache
      validateProcessCache().catch(() => {});
      reapOrphanedTmuxClients().catch(() => {});

      // Prune the daemon's internal tracking of started sessions older than
      // STARTED_SESSION_TTL_MS. Two cases:
      //   - tmux has-session fails → the session is genuinely gone, just untrack.
      //   - tmux still exists → stop tracking it but leave the pane alone. The
      //     user may still be using it; "agent process not visible" is the weak
      //     signal we no longer trust as grounds for tearing down a pane.
      for (const [convId, entry] of startedSessionTmux.entries()) {
        if (now - entry.startedAt > STARTED_SESSION_TTL_MS) {
          try {
            await tmuxExec(["has-session", "-t", entry.tmuxSession], {
              timeout: 3000,
              killSignal: "SIGKILL",
            });
            log(
              `Untracking started session ${entry.tmuxSession} after ${Math.round((now - entry.startedAt) / 3600000)}h (leaving tmux in place)`,
            );
            deleteStartedSession(convId);
          } catch {
            deleteStartedSession(convId);
          }
        }
      }

      // Zombie reaping of untracked cc-resume-*/cc-claude-* tmux sessions has been
      // removed. It used the same weak isTmuxAgentAlive signal that we no longer
      // act on. Orphan accumulation is a manual cleanup — `tmux kill-session` from
      // a shell, or the UI's Kill & restart on a specific conversation.

      // Mark stale agent-status files as completed (session ended without SessionEnd hook)
      try {
        let revivesThisPass = 0;
        for (const {
          sessionId,
          filePath,
          data,
        } of await stationHandsFirstForRevive(
          await readAgentStatusFiles(),
          now,
        )) {
          try {
            if (!data?.ts) continue;
            const ageMs = now - data.ts * 1000;
            // Cheap time gate first, so we only pay for a process lookup on
            // sessions that are actually stale by time.
            const predatesBoot = data.ts * 1000 < MACHINE_BOOTED_AT;
            if (!paneStaleEnough(data.status, ageMs, predatesBoot)) continue;
            const convId = deps.conversationCache[sessionId];
            if (!convId) {
              await fs.promises.unlink(filePath).catch(() => {});
              continue;
            }
            // A turn that was still open is the turn claim's to settle or resume
            // (turnClaims.ts). A status from before the ledger existed opens it.
            // A claim released since (a kill, a restart) refuses it: then the
            // file is stale, and the sweep below settles it as before.
            // A claimed session is the pass's whatever its file says (a death during an automatic compaction).
            if (turnClaims().get(sessionId)) continue;
            if (
              claimTransition(data.status ?? "") === "open" &&
              turnClaims().open(sessionId, convId, data.ts * 1000)
            )
              continue;
            // An SDK session's Claude has no tty for the process lookup below to find, and its host
            // says itself when it is gone: idle there is a person not typing, not an exit. Matched by
            // conversation, so a session id left behind by a /clear is skipped too.
            if (claudeSdkBackend?.owns(convId)) continue;
            // Stale by time — but is the agent actually gone, or just idling for
            // the user? Only reap when the process table ANSWERED and nothing was
            // there; a probe that threw is carried as `unverifiable` (see predicate).
            const verdict = await staleSessionVerdictFromProbe(
              { status: data.status, ageMs, predatesBoot },
              () =>
                findSessionProcess(
                  sessionId,
                  detectSessionAgentType(sessionId),
                ).catch((err) => {
                  // Logged where the failure is still legible, then rethrown so the
                  // verdict carries it as `unverifiable` rather than as an absence.
                  log(
                    `Watchdog: could not check ${sessionId.slice(0, 8)} for a live agent (${err instanceof Error ? err.message : String(err)}) — leaving it alone until the next sweep`,
                  );
                  throw err;
                }),
            );
            if (!authorizesTeardown(verdict)) continue;
            // Why: a session MOVED to another machine leaves its status file here,
            // and this device's process table says nothing about an agent running
            // over there — only the owning device may report an exit. An owner
            // lookup that fails is not permission either; the next sweep retries
            // (ct-49557).
            const ownership = await deps.syncService
              .getConversationOwnerInfo(convId)
              .then((info) => !ownedByAnotherDevice(info))
              .catch(() => false);
            if (!authorizesTeardown(confineToOwningDevice(verdict, ownership)))
              continue;
            // A process that died mid-work is brought back rather than closed
            // (midWorkRevive.ts). Deferred revives keep the status file, so the
            // next pass finds them again.
            if (REVIVE_CANDIDATE_STATUSES.has(data.status ?? "")) {
              const outcome = await reviveMidWorkSession(
                deps.syncService,
                sessionId,
                convId,
                data.status,
                ageMs,
                now,
                revivesThisPass,
              );
              if (outcome === "revived") revivesThisPass++;
              if (outcome !== "declined") {
                if (outcome === "revived")
                  await fs.promises.unlink(filePath).catch(() => {});
                continue;
              }
            }
            markDeadSessionCompleted(
              deps.syncService,
              convId,
              sessionId,
              `Watchdog: stale ${data.status} session ${sessionId.slice(0, 8)} conv=${convId.slice(0, 12)} (${Math.round(ageMs / 60000)}min, no live process)`,
            );
          } catch (err) {
            log(
              `Watchdog: status sweep failed for ${path.basename(filePath)}: ${err instanceof Error ? err.message : String(err)}`,
              "warn",
            );
          }
        }
      } catch (err) {
        log(
          `Watchdog: status sweep failed: ${err instanceof Error ? err.message : String(err)}`,
          "warn",
        );
      }
      void requestTurnClaimRecovery();

      // Tier 3 warm pool (opt-in): after stale files are reaped above, re-warm the most
      // recently-active sessions whose agent has died so a follow-up skips the cold boot.
      try {
        await prewarmRecentlyActiveSessions(deps);
      } catch (err) {
        log(
          `Warm pool tick error: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      // Check for watcher staleness -- only restart if idle for 60+ min.
      // Short idle periods are normal (no active sessions, nighttime, etc.)
      const watcherIdleMinutes = Math.floor(
        (now - lastWatcherEventTime) / 60000,
      );
      if (watcherIdleMinutes >= 60) {
        log(`Watcher idle for ${watcherIdleMinutes}min, restarting`);
        // Guard with a timeout. The synchronous form of this call previously
        // deadlocked the event loop indefinitely against bun's File Watcher
        // thread on an os_unfair_lock (see recursiveWatcher.restart()).
        // Promise.race lets the watchdog tick recover even if the deadlock recurs.
        try {
          await Promise.race([
            deps.watcher.restart(),
            new Promise((_, reject) =>
              setTimeout(
                () => reject(new Error("watcher restart timeout after 10s")),
                10_000,
              ),
            ),
          ]);
          lastWatcherEventTime = now;
          log(`Watcher restarted successfully`);
        } catch (err) {
          logError(
            "Failed to restart watcher",
            err instanceof Error ? err : new Error(String(err)),
          );
        }
      }

      const WATCHDOG_CONCURRENCY = bootPacingNow().watchdogSyncConcurrency;
      const WATCHDOG_MAX_STALE_PER_TYPE = 200;

      const find = async <T>(finder: () => Promise<T[]>): Promise<T[]> => {
        try {
          return (await finder()).slice(0, WATCHDOG_MAX_STALE_PER_TYPE);
        } catch (error) {
          if (!(error instanceof WorkerUnavailable)) throw error;
          return [];
        }
      };
      const staleClaudeFiles = await find(findStaleSessionFiles);
      const staleCodexFiles = await find(findStaleCodexSessionFiles);
      const staleCursorSessions = await find(findStaleCursorSessions);
      const staleCursorTranscriptFiles = await find(
        findStaleCursorTranscriptFiles,
      );
      const totalStale =
        staleClaudeFiles.length +
        staleCodexFiles.length +
        staleCursorSessions.length +
        staleCursorTranscriptFiles.length;

      if (totalStale === 0) {
        return;
      }

      log(
        `Watchdog: Detected ${totalStale} files needing sync (concurrent=${WATCHDOG_CONCURRENCY}, cap=${WATCHDOG_MAX_STALE_PER_TYPE})`,
      );

      const currentRestarts = state?.watchdogRestarts || 0;
      saveDaemonState({ watchdogRestarts: currentRestarts + 1 });

      await runBounded(
        staleClaudeFiles,
        WATCHDOG_CONCURRENCY,
        async (filePath) => {
          const parts = filePath.split(path.sep);
          const sessionId = resolveSessionId(filePath);
          const subagentsIndex = parts.lastIndexOf("subagents");
          const projectDirName =
            parts[subagentsIndex >= 2 ? subagentsIndex - 2 : parts.length - 2];
          const parentConversationId =
            subagentsIndex >= 1
              ? deps.conversationCache[parts[subagentsIndex - 1]]
              : undefined;
          const projectPath = resolveTranscriptProjectPath(
            filePath,
            projectDirName,
          );
          if (
            transcriptScopeRefusal(
              projectPath,
              deps.config,
              launchedTranscript(sessionId, filePath),
            )
          )
            return;

          log(`Watchdog: Syncing stale session ${sessionId}`);
          await deps.handoff.syncClaudeTranscript(
            filePath,
            sessionId,
            projectPath,
            parentConversationId,
          );
        },
        "Watchdog worker",
      );

      await runBounded(
        staleCodexFiles,
        WATCHDOG_CONCURRENCY,
        async (filePath) => {
          const filename = path.basename(filePath, ".jsonl");
          const match = filename.match(
            /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i,
          );
          const sessionId = match ? match[1] : filename;
          // An out-of-scope rollout never gets a position, so it is stale on every tick.
          if (
            transcriptScopeRefusal(
              (await codexRolloutCwd(filePath)) ?? null,
              deps.config,
            )
          )
            return;

          log(`Watchdog: Syncing stale Codex session ${sessionId}`);

          await processCodexSession(
            filePath,
            sessionId,
            deps.syncService,
            deps.config.user_id!,
            deps.config.team_id,
            deps.conversationCache,
            deps.retryQueue,
            deps.pendingMessages,
            deps.titleCache,
            deps.updateState,
          );
        },
        "Watchdog worker",
      );

      await runBounded(
        staleCursorSessions,
        WATCHDOG_CONCURRENCY,
        async (cursorSession) => {
          if (
            transcriptScopeRefusal(
              cursorSession.workspacePath,
              deps.config,
              launchedTranscript(cursorSession.sessionId),
            )
          )
            return;

          log(
            `Watchdog: Syncing stale Cursor session ${cursorSession.sessionId}`,
          );
          await deps.handoff.syncCursorDatabase(
            cursorSession.dbPath,
            cursorSession.sessionId,
            cursorSession.workspacePath,
          );
        },
        "Watchdog worker",
      );

      await runBounded(
        staleCursorTranscriptFiles,
        WATCHDOG_CONCURRENCY,
        (filePath) => deps.syncStaleCursorTranscript(filePath),
        "Watchdog worker",
      );

      log(`Watchdog: Sync completed for ${totalStale} files`);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const stack = err instanceof Error && err.stack ? `\n${err.stack}` : "";
      log(`Watchdog cycle aborted: ${errMsg}${stack}`);
    } finally {
      watchdogRunning = false;
    }
  }, WATCHDOG_INTERVAL_MS);
}

// Stop for a configuration fact no restart can change, and say so in a way a
// supervisor can read: the stamp is what makes both watchdog forms stop reviving
// this daemon every minute into the same failure (supervision.ts). Everything
// here must survive a broken ~/.codecast, so nothing depends on the log file.
function exitDoNotRestart(reason: string): never {
  console.error(
    `${reason}\nThe daemon will not be restarted until this is fixed. Then run: cast start`,
  );
  writeDaemonExitStamp(reason, CONFIG_DIR);
  try {
    fs.appendFileSync(
      LOG_FILE,
      `[${new Date().toISOString()}] [FATAL-CONFIG] ${reason}\n`,
    );
  } catch {}
  process.exit(EXIT_DO_NOT_RESTART);
}

const HERD_TICK_MS = 3_000;
let herdTickRunning = false;
let herdTitles: HerdTitles | null = null;

/** One mirror pass into the `cast herd` session. Costs one stat when no herd
 *  is open, and one socket read plus one tmux list when one is. */
async function tickHerd(titleCache: TitleCache): Promise<void> {
  if (herdTickRunning) return;
  const socketPath = herdrSocketPath(HERD_SESSION);
  if (
    !(await fs.promises.access(socketPath).then(
      () => true,
      () => false,
    ))
  )
    return;
  herdTickRunning = true;
  try {
    if (!(await herdViewerAlive(socketPath))) {
      await syncHerdStatus(socketPath, []);
      return;
    }
    const panes = await listCodecastPanesAsync();
    herdTitles ??= serverTitles(readConfig());
    await herdTitles.refresh(panes.flatMap((p) => p.sessionId ?? []));
    const members = herdMembers(panes, {
      status: currentAgentStatus,
      title: (sessionId) => herdTitles?.get(sessionId) ?? titleCache[sessionId],
    });
    await syncHerdStatus(socketPath, members, (m) => log(`[HERD] ${m}`));
  } catch {
    // A socket file left by a stopped server: nothing to mirror into.
  } finally {
    herdTickRunning = false;
  }
}
async function main(): Promise<void> {
  // Refuse before any state, lock, or exit-handler setup: on Windows the daemon
  // spawned a visible console window per background child (git, codex, cast) —
  // hundreds within minutes. Exit 0 so Task Scheduler does not retry.
  if (!daemonSupportedOnPlatform()) {
    console.error(WINDOWS_DAEMON_UNSUPPORTED_MESSAGE);
    process.exit(0);
  }

  // Config error 1: no HOME. CONFIG_DIR is built from it, so an unset HOME sends
  // the pid file, the config and the state file to a relative
  // "undefined/.codecast" that nothing else reads. Every launcher we ship sets
  // HOME (launchd's gui domain, the systemd unit in provisionLinux.ts, any login
  // shell), so an unset one is a broken unit — and a restart cannot set it.
  if (!process.env.HOME) {
    exitDoNotRestart(
      "HOME is not set, so the daemon cannot locate ~/.codecast — set HOME in the launchd or systemd job that starts it",
    );
  }

  // Config error 2: ~/.codecast cannot be created or written (a read-only home,
  // an ownership mismatch after a restore, a CODECAST_DIR pointing at a file).
  // Without it the daemon can neither read its config nor write its pid, and
  // every restart meets the same filesystem — today that is a launchd and
  // watchdog hot loop with the reason buried in launchd.err.log.
  try {
    ensureConfigDir();
  } catch (err) {
    exitDoNotRestart(
      `Cannot create or write ${CONFIG_DIR}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  // Past the config gate: re-arm supervision for whatever stopped a previous
  // daemon, since a human clearly fixed it and started us.
  clearDaemonExitStamp(CONFIG_DIR);
  ensureCastAlias();

  // On the host, every git/ssh the daemon itself runs (the gitPlane sweep,
  // WIP snapshot pushes) looks for the laptop's forwarded agent at the path
  // the bridge links (cloud/agentBridge.ts). A dangling path is ignored by
  // ssh, which falls through to the ssh config block's IdentityFile.
  if (isRemoteDevice() && !process.env.SSH_AUTH_SOCK)
    process.env.SSH_AUTH_SOCK = HOST_AGENT_SOCK;

  if (!acquireLock()) {
    const existingPid = fs.readFileSync(PID_FILE, "utf-8").trim();
    console.error(`Daemon already running (PID: ${existingPid}). Exiting.`);
    process.exit(0);
  }

  // Nobody watches the daemon: a locked keychain fails its calls instead of prompting (proc.ts).
  refuseKeychainCallsWhileLocked();

  // The control plane outranks the work it supervises (threadQos.ts).
  if (!raiseThreadToInteractiveQos() && process.platform === "darwin")
    log(
      "[RESOURCES] could not raise the daemon thread to interactive QoS; it competes with the fleet at default priority",
    );

  // Refresh the session-start hooks on boot when stable mode is enabled: the
  // scripts and the opencode plugin ship with the CLI (they delegate to
  // `codecast stable-context`), so installed copies from an older CLI must be
  // rewritten without waiting for the user to re-run `cast stable`. Also
  // covers a client installed after `cast stable` ran. Idempotent.
  try {
    if (readConfig()?.stable_mode) {
      const { installAllStableHooks } = await import("./stableContext.js");
      installAllStableHooks();
    }
  } catch {}

  // The tmux server may have been started from inside a Claude Code session
  // and be seeding every new pane with that session's markers (see
  // AGENT_SCRUBBED_ENV_VARS). Clear them once per boot.
  scrubTmuxGlobalEnv();

  // Settings-level backstop for the same class: pin transcript persistence ON
  // in ~/.claude/settings.json so even a claude codecast didn't launch keeps
  // its transcript when a leaked CLAUDE_CODE_CHILD_SESSION reaches it
  // (agentEnv.ts). Re-asserted hourly (scheduled beside the heartbeat): a
  // dotfiles sync or another tool rewriting settings.json would otherwise
  // drop the pin until the next daemon restart.
  assertClaudePersistencePin();

  // Exit guard: respawn with backoff if crash looping.
  // Skip self-respawn when running under launchd (KeepAlive handles restarts).
  const underLaunchd = isManagedByLaunchd();
  process.on("exit", (code) => {
    exitDaemonWorkersSync();
    // Reap the opencode serve sidecar on EVERY exit path (crash, self-update respawn,
    // fatal, hard-exit timer) — it isn't spawned detached, but process.exit doesn't
    // kill it either, so without this a dying daemon orphans a live unauthenticated
    // serve. stop() sends SIGTERM synchronously here and is idempotent.
    try {
      opencodeServerInstance?.stop();
    } catch {}
    flushLogBuffer();
    persistLogQueue();
    if (skipRespawn || underLaunchd) return;
    // A terminal config exit must not be respawned by the daemon either: its own
    // crash-backoff loop would relaunch into the same failure and count it as a
    // crash loop (see exitDoNotRestart).
    if (code === EXIT_DO_NOT_RESTART) return;
    if (code !== 0) {
      const { count, backoffMinutes } = recordCrash();
      if (backoffMinutes > 0) {
        try {
          fs.appendFileSync(
            LOG_FILE,
            `[${new Date().toISOString()}] CRASH LOOP: ${count} crashes, backing off ${backoffMinutes}min before respawn\n`,
          );
        } catch {}
        try {
          spawn(
            "sh",
            [
              "-c",
              `sleep ${backoffMinutes * 60} && "${process.execPath}" ${process.argv
                .slice(1)
                .map((a) => `"${a}"`)
                .join(" ")}`,
            ],
            {
              detached: true,
              stdio: "ignore",
              env: replacementEnv(),
            },
          ).unref();
        } catch {}
        return;
      }
    } else {
      clearCrashCount();
    }
    try {
      spawn(process.execPath, process.argv.slice(1), {
        detached: true,
        stdio: "ignore",
        env: replacementEnv(),
      }).unref();
    } catch {}
  });

  process.on("uncaughtException", async (err) => {
    // Kill the unauthenticated serve sidecar immediately — don't leave it live during
    // the async log-flush below or after the exit. (The "exit" handler is the
    // catch-all; this shrinks the crash-time exposure window.)
    try {
      opencodeServerInstance?.stop();
    } catch {}
    logError("Uncaught exception", err);
    persistLogQueue();
    sendLogImmediate("error", `UNCAUGHT EXCEPTION: ${err.message}`, {
      error_code: err.name,
      stack: err.stack?.slice(0, 1000),
    });
    await flushRemoteLogs().catch(() => {});
    process.exit(1);
  });

  process.on("unhandledRejection", async (reason) => {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    logError("Unhandled rejection", err);
    await flushRemoteLogs().catch(() => {});
  });

  try {
    daemonVersion = getVersion();
  } catch {
    daemonVersion = "unknown";
  }

  // A version change since the last boot means a self-update restarted us —
  // the interactive `cast update` paths (which refresh snippets) never ran, so
  // shell out to `snippets-refresh` to bring every enabled snippet's text to
  // this binary's versions. Detected BEFORE the version file is overwritten.
  let bootedNewVersion = false;
  try {
    const priorVersion = fs.existsSync(VERSION_FILE)
      ? fs.readFileSync(VERSION_FILE, "utf-8").trim()
      : "";
    bootedNewVersion = !!priorVersion && priorVersion !== daemonVersion;
  } catch {}

  try {
    fs.writeFileSync(VERSION_FILE, daemonVersion, { mode: 0o600 });
  } catch {}

  try {
    fs.writeFileSync(BUILD_FILE, DAEMON_BUILD_ID, { mode: 0o600 });
  } catch {}

  activeConfig = readConfig();
  loadPersistedLogQueue();

  if (bootedNewVersion) {
    log(
      `[SNIPPET] version changed to v${daemonVersion} — refreshing enabled snippets`,
    );
    runCastCommand(["snippets-refresh"], {
      timeoutMs: 60 * 1000,
      env: harnessCauseEnv(
        consumeUpdateRequested()
          ? {
              why: `update to v${daemonVersion}, requested in codecast`,
              automatic: false,
            }
          : { why: `automatic update to v${daemonVersion}`, automatic: true },
      ),
    }).catch((e) =>
      logError(
        "snippets-refresh after update failed",
        e instanceof Error ? e : new Error(String(e)),
      ),
    );
  }

  // Report crash recovery if we had crashes before this successful startup
  let crashRecoveryInfo = "";
  let crashCountAtBoot: number | undefined;
  if (fs.existsSync(CRASH_FILE)) {
    try {
      const crashes = JSON.parse(fs.readFileSync(CRASH_FILE, "utf-8"));
      if (crashes.count > 0) {
        crashRecoveryInfo = ` (recovered from ${crashes.count} crashes)`;
        crashCountAtBoot = crashes.count;
      }
    } catch {}
  }
  clearCrashCount();

  const isRestart = process.env.CODECAST_RESTART === "1";
  const startMsg = `v${daemonVersion} PID=${process.pid}${isRestart ? " (restart after update)" : ""}${crashRecoveryInfo}`;
  logLifecycle("daemon_start", startMsg);
  sendLogImmediate("info", `[LIFECYCLE] daemon_start: ${startMsg}`, {
    error_code: "daemon_start",
  });
  log(`PID: ${process.pid}`);

  try {
    if (getMachineKey().rotated) {
      const msg = `machine key rotated: ~/.codecast/.machine_key was cloned from different hardware (Migration Assistant / disk clone) — this machine now has device_id ${deviceId()}`;
      logLifecycle("machine_key_rotated", msg);
      sendLogImmediate("info", `[LIFECYCLE] machine_key_rotated: ${msg}`, {
        error_code: "machine_key_rotated",
      });
    }
  } catch {}

  if (isSyncPaused()) {
    log(
      "⚠️  Sync is PAUSED via environment variable (CODE_CHAT_SYNC_PAUSED or CODECAST_PAUSED)",
    );
  }

  saveDaemonState({
    connected: false,
    runtimeVersion: getVersion(),
    lastHeartbeatTick: Date.now(),
  });

  // Guarantee our supervisor exists. If an upgrade/login race left the watchdog
  // booted out, restore it now so the daemon is never left without a backstop.
  void ensureWatchdogSupervised(true);

  // Start heartbeat immediately so the daemon doesn't appear "blocked" during slow init
  const eventLoopMonitorInterval = startEventLoopMonitor();

  // Cautious boot: the hang marker is consumed by the probe just started and
  // parked in the state file, the crash counter was read above, and host
  // pressure is three cheap probes. Together they decide how hard the heavy
  // fan-outs below may push (bootPacing.ts); every signal fails open to normal.
  try {
    const hang = readDaemonState({ fresh: true }).lastHang;
    const hangAgeMs = hang ? Date.now() - hang.detected_at : undefined;
    bootPacing = planBootPacing({
      hangAgeMs,
      crashCount: crashCountAtBoot,
      watchdogRule: hang?.watchdog_rule,
      ...(await readHostPressure()),
    });
  } catch {}
  log(`boot pacing: ${bootPacing.tier} (${bootPacing.reason})`);
  saveDaemonState({
    bootPacingTier: bootPacing.tier,
    bootPacingReason: bootPacing.reason,
  });

  const { config, convexUrl } = await waitForConfig();
  activeConfig = config;
  log(`User ID: ${config.user_id}`);
  pendingAccountClaimUser = previousAccountToClaim(
    readDeviceAccountStamp(CONFIG_DIR),
    config.user_id,
  );
  if (pendingAccountClaimUser) {
    log(
      `[AUTH] this machine last synced as ${pendingAccountClaimUser}; its sessions will move to ${config.user_id}`,
    );
  } else if (config.user_id) {
    try {
      writeDeviceAccountStamp(CONFIG_DIR, config.user_id, config.auth_token);
    } catch {
      /* claim path records it */
    }
  }
  log(`Convex URL: ${convexUrl}`);
  if (config.auth_token) {
    log(`Auth token: ${maskToken(config.auth_token)}`);
  }
  if (config.excluded_paths) {
    log(`Excluded paths: ${config.excluded_paths}`);
  }

  const syncService = new SyncService({
    convexUrl,
    authToken: config.auth_token,
    userId: config.user_id,
  });
  syncServiceRef = syncService;
  hookServer = startHookServer();
  // Before any transcript is read: redactSecrets replaces this machine's real
  // secret values from here on (known-value-redaction.ts).
  liveTranscriptRetries.start();
  let primedWorkerIndex = false;
  const workerActive = Promise.withResolvers<void>();
  const afterWorkerActivation = (start: () => unknown) =>
    workerActive.promise.then(() => {
      if (!shutdownRun) return start();
    });
  observeDaemonWorkers({
    onActive: () => {
      workerActive.resolve();
      liveTranscriptRetries.retry();
      if (!primedWorkerIndex)
        void primeSessionFileIndexAtBoot().then(() => {
          primedWorkerIndex = sessionFileIndexReady;
        });
    },
    onHealth: (side, health) => saveDaemonState({ [side]: health }),
    log,
  });
  startKnownValueRedaction({
    onSnapshot: (values) => {
      void refreshWorkerRedaction(values);
    },
    home: process.env.HOME || require("os").homedir(),
    configDir: CONFIG_DIR,
    env: () => process.env,
    cwds: () => [
      ...transcriptProjectPathCache.values(),
      ...sessionCwdCache.values(),
    ],
    codecastSecrets: () => {
      const token = readConfig()?.auth_token;
      if (!token) return [];
      try {
        return [token, secretFromStored(token)];
      } catch {
        return [token];
      }
    },
    vault: vaultRedactionSource({
      endpoint: () => {
        const siteUrl = getSiteUrl();
        const apiToken = getAuthToken();
        return siteUrl && apiToken ? { siteUrl, apiToken } : null;
      },
      log,
    }),
    log,
  });
  void configureDaemonWorkers().catch((error) =>
    logError("worker configuration failed", error),
  );
  void afterWorkerActivation(resumeStartedSessionDiscovery);

  const stopTerminalTyping = startDaemonTerminalTyping(
    convexUrl,
    config.auth_token,
    observePaneInput,
  );
  syncService.setDeliveryEchoes(deliveryEchoLedger());
  const transcriptUplink = startTranscriptUplink(syncService, {
    convexUrl,
    account: config.user_id,
    readConfig,
    logError,
    openUplink: (syncTarget, opts) =>
      import("./daemon-transcript-uplink.js").then(({ openTranscriptUplink }) =>
        openTranscriptUplink(syncTarget, opts),
      ),
    openRoute: (opening) =>
      import("@codecast/transcript-ingest").then(
        async ({ openTranscriptUplinkRoute }) =>
          openTranscriptUplinkRoute(await sharedSupervisorBus(), opening),
      ),
  });
  const boot: DaemonBootParts = {};
  let commandUnsubscribe: (() => void) | null = null;
  let shutdownRun: Promise<void> | undefined;
  const bootStop = createBootStop(() => shutdownRun !== undefined, log);
  const shutdown = (exitCode = 0) => (shutdownRun ??= runShutdown(exitCode));
  const runShutdown = async (exitCode: number) => {
    const terminalTypingStopped = stopTerminalTyping?.();
    liveTranscriptRetries.close();
    await closeDaemonWorkers();
    stopEvalsBridge();
    void mirrorProcess
      ?.stop()
      .catch((err) =>
        log(
          `[MIRROR] stop failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
    for (const [key] of [...reaches.entries()])
      reaches.close(key, "daemon shutting down");
    browserLinks?.closeAll("daemon shutting down");
    appServerShuttingDown = true;
    clearInterval(boot.appServerRecoveryTimer);
    skipRespawn = true;
    log("Shutting down gracefully");

    // Hard exit guarantee: if graceful shutdown takes too long, force exit.
    // This prevents zombie daemons that hold the event loop open via in-flight retries.
    const hardExitTimer = setTimeout(() => {
      try {
        fs.appendFileSync(
          LOG_FILE,
          `[${new Date().toISOString()}] [CRITICAL] Hard exit after shutdown timeout\n`,
        );
      } catch {}
      releasePidFileIfOwned(PID_FILE, process.pid);
      clearDaemonStampsIfUnheld();
      process.exit(1);
    }, 15_000);
    hardExitTimer.unref();
    fencedStartGate.close();
    await heartbeatSupervisor.close();
    if (terminalTypingStopped) await terminalTypingStopped;

    saveDaemonState({ connected: false });

    await boot.fencedRuntime?.stop();
    await transcriptUplink?.close();

    if (commandUnsubscribe) {
      commandUnsubscribe();
    }

    clearInterval(boot.watchdogInterval);
    clearInterval(boot.versionCheckInterval);
    clearInterval(boot.reconciliationInterval);
    clearInterval(eventLoopMonitorInterval);
    clearInterval(boot.statusCleanupInterval);
    await stopWorktreePools();
    log("Watchdog and reconciliation stopped");

    stopHookServer();
    boot.statusWatcher?.stop();
    boot.watcher?.stop();
    boot.cursorWatcher?.stop();
    boot.cursorTranscriptWatcher?.stop();
    for (const dirEventWatcher of boot.dirEventWatchers ?? []) {
      dirEventWatcher.stop();
    }
    codexAppServerInstance?.stop();
    codexApprovalHookShutdown?.();
    opencodeServerInstance?.stop();

    // Drain the retry queue before stopping it. The ops survive a restart
    // either way (the queue persists on process exit), but every one of them
    // otherwise waits out the whole restart before its first retry. A few
    // seconds here delivers most of them now, and fits inside the 15s hard exit.
    // Guarded on its own. A throw from the queue here would reach the signal
    // handler's catch, which exits(1) before the pid file release, the stamp
    // cleanup, the remote log flush and the stop lifecycle line.
    const queue = boot.transcriptRetry?.queue;
    try {
      const pendingOps = queue?.getQueueSize() ?? 0;
      if (queue && pendingOps > 0) {
        log(`Flushing ${pendingOps} pending retry operation(s) before exit`);
        const remaining = await flushRetryQueueForShutdown(
          queue,
          SHUTDOWN_FLUSH_MS,
        );
        log(
          remaining > 0
            ? `Retry flush left ${remaining} operation(s) queued for the next boot`
            : `Retry flush drained the queue`,
        );
      }
    } catch (err) {
      log(
        `Retry flush failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    await boot.transcriptRetry?.dispose().catch(() => {});

    // Give back any command lease still held, so the next daemon on this device
    // is offered the command now rather than after the grace window.
    try {
      const shutdownConfig = readConfig();
      if (shutdownConfig) {
        const released = await releaseHeldCommandClaims(shutdownConfig);
        if (released > 0) log(`Released ${released} command claim(s)`);
      }
    } catch (err) {
      log(
        `Command claim release failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    await sessionProcessLifecycle.stop();
    await boot.ingestLifecycle?.stop();
    await closeSharedSupervisorBus();
    transcriptRetryOwners.stop();
    subagentFinish.stop();
    await bootStop.settled();

    if (releasePidFileIfOwned(PID_FILE, process.pid)) {
      log("PID file removed");
    }

    clearDaemonStampsIfUnheld();

    logLifecycle("daemon_stop", "graceful shutdown");
    sendLogImmediate("info", "[LIFECYCLE] daemon_stop: graceful shutdown", {
      error_code: "daemon_stop",
    });
    await flushRemoteLogs();
    persistLogQueue();
    process.exit(exitCode);
  };
  daemonShutdown = shutdown;
  if (
    !(await ensureSessionProcessOrExit(
      sessionProcessLifecycle,
      loadSessionProcessHost,
      exitAfterSupervisorFailure,
    ))
  ) {
    return;
  }
  if (bootStop.stopped()) return;

  // Open the Convex WebSocket now, before the tmux warm restart. That scan
  // awaits every managed pane (133s for 135 sessions on 2026-09-15) and used
  // to be the first moment ConvexClient was constructed, so `cast status`
  // read connected:false for the whole blackout even while HTTP heartbeats
  // succeeded. Tracking here lets the socket come up in parallel with the
  // scan; the live query subscriptions still attach later, once their
  // handlers exist.
  try {
    bindConvexConnectionState(syncService.getSubscriptionClient(), {
      saveConnected: (connected) => saveDaemonState({ connected }),
      onChange: (connected) =>
        log(`Convex WebSocket ${connected ? "connected" : "disconnected"}`),
      onRestored: () => {
        retryQueueRef?.notifyConnectionRestored();
        sendHeartbeat().catch(() => {});
      },
    });
  } catch (err) {
    logWarn(
      `Could not subscribe to Convex connection state: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // Now that the port answers, sweep any daemon that is running without the
  // pid file. Off the loop and off the boot path: it spawns `ps`.
  void sweepOrphanDaemons();

  // And any tmux server generation the live one has orphaned, which holds panes
  // and agents nothing can reach. Same shape: off the loop, off the boot path.
  void sweepStaleTmuxServers();
  // Build the workflow-origin index off the delivery path: the first resume
  // after a restart otherwise waits out the whole walk.
  void workflowAgentTranscriptPathFor("").catch(() => {});

  // Hand back whatever the previous daemon on this machine claimed and never
  // finished, so a resume or a kill it was holding is offered to us now instead
  // of after the two minute grace window.
  void releaseStrandedCommandClaims(config).catch(() => {});

  // Register this device EARLY + on its own interval, so device presence never
  // depends on the rest of (potentially slow/headless-stalling) init. Logs the
  // first result for diagnosability.
  // Register this device early + on its own interval, so device presence never
  // depends on later (potentially slow) init steps.
  void heartbeatSupervisor.start(
    (exit) =>
      loadSupervisor().then(({ edge }) =>
        edge.startMachine({
          log,
          exit,
          heartbeatFlush: createHeartbeatFlushHost(),
        }),
      ),
    exitAfterSupervisorFailure,
  );
  void sendHeartbeat().catch(() => {});
  const ingestLifecycle = startTranscriptIngestLifecycle({
    load: (host) =>
      import("@codecast/transcript-ingest").then(
        ({ createTranscriptIngestService }) =>
          sharedSupervisorBus().then((bus) =>
            createTranscriptIngestService({ bus, host }),
          ),
      ),
    drainLegacy: () => transcriptRetryOwners.drain(),
    heartbeat: () => sendHeartbeat(),
    intervalMs: HEARTBEAT_INTERVAL_MS,
    log,
    logError,
  });
  boot.ingestLifecycle = ingestLifecycle;

  // Hourly re-assert of the settings-level transcript pin (asserted once at
  // boot already) — converges a settings.json rewritten out from under us.
  setInterval(assertClaudePersistencePin, 3_600_000);

  // Hourly too: a socket replacement can happen at any point in a daemon's life,
  // and the boot sweep only covers generations orphaned before we started.
  setInterval(() => {
    void sweepStaleTmuxServers();
  }, 3_600_000);

  void checkForForcedUpdate(syncService);

  // Repair any project paths that were stored incorrectly (one-time on startup)
  repairProjectPaths(syncService, config).catch((err) => {
    log(
      `Failed to repair project paths: ${err instanceof Error ? err.message : String(err)}`,
    );
  });

  // Once per machine: the `codex exec` runs that became inbox cards before a
  // headless run was created outside the inbox (headlessRuns.ts).
  if (config.user_id) {
    const repairUserId = config.user_id;
    repairLeakedHeadlessCodexRuns({
      sessionsDir: path.join(process.env.HOME || "", ".codex", "sessions"),
      markerFile: path.join(CONFIG_DIR, "repairs", "headless-codex-runs.json"),
      conversations: readConversationCache(),
      readHead: (file) => readFileHeadLines(file, 1),
      mark: async (sessionId) => {
        await syncService.createConversation({
          userId: repairUserId,
          teamId: config.team_id,
          sessionId,
          agentType: "codex",
          isSubagent: true,
        });
      },
    })
      .then((marked) => {
        if (marked)
          log(
            `Marked ${marked} headless Codex run(s) that had surfaced as inbox cards`,
          );
      })
      .catch((err) => {
        log(
          `Failed to repair headless Codex runs: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
  }

  // Backfill plan_mode plans from JSONL files that the daemon missed (e.g., sessions completed before daemon started)
  backfillPlanModeFromJSONL(syncService).catch((err) => {
    log(
      `Failed to backfill plan_mode from JSONL: ${err instanceof Error ? err.message : String(err)}`,
    );
  });

  setInterval(() => {
    flushRemoteLogs().catch(() => {});
  }, LOG_FLUSH_INTERVAL_MS);

  setInterval(() => {
    logHealthSummary().catch(() => {});
    sendHeartbeat().catch(() => {});
    checkDiskVersionMismatch().catch(() => {});
    checkSourceChanged().catch(() => {});
    sweepHostDiskIfDue().catch(() => {});
    ensureWatchdogSupervised().catch(() => {});
  }, HEALTH_REPORT_INTERVAL_MS);
  // The source this daemon booted on, read before anything can change it.
  checkSourceChanged().catch(() => {});

  setInterval(() => {
    pollDaemonCommands().catch(() => {});
  }, 10_000);

  // On a cloud Mac: move each pushed login into the keychain Claude reads.
  const adoptPushedLogin = (): void => {
    if (adoptPushedCredential())
      log(
        "[REMOTE-AUTH] copying the pushed login into this Mac's keychain from the login session (logs/adopt-login.log)",
      );
  };
  if (isRemoteDevice()) {
    adoptPushedLogin();
    setInterval(adoptPushedLogin, REMOTE_CRED_CHANGE_TICK_MS);
  }

  // Keep the remote Mac's copied credential fresh (it can't /login itself).
  setTimeout(() => {
    pushCredentialToRemoteHosts("daemon start").catch(() => {});
  }, 60_000 * bootPacing.fanoutOffsetScale);
  setInterval(() => {
    pushCredentialToRemoteHosts("periodic").catch(() => {});
  }, REMOTE_CRED_REFRESH_INTERVAL_MS);
  // Fast tick: propagate any local credential change (a /login, an account
  // switch, CC's own self-refresh) within ~a minute. Hash-gated, so the
  // common no-change tick costs one keychain read and no ssh.
  setInterval(() => {
    pushCredentialToRemoteHosts("credential_changed", {
      onlyIfChanged: true,
    }).catch(() => {});
  }, REMOTE_CRED_CHANGE_TICK_MS);

  // Fan the provider-key store out to remotes on the same cadence (pl-207): once at
  // start (backfill a new remote), and a hash-gated fast tick that propagates a
  // `cast keys` change within ~a minute. A watch on the store file (below) makes the
  // common case near-instant; this tick is the backfill/safety net.
  setTimeout(() => {
    pushProviderKeysToRemoteHosts("daemon start").catch(() => {});
  }, 62_000 * bootPacing.fanoutOffsetScale);
  setInterval(() => {
    pushProviderKeysToRemoteHosts("periodic", { onlyIfChanged: true }).catch(
      () => {},
    );
  }, REMOTE_CRED_CHANGE_TICK_MS);
  // The account pool (ccPool.ts): seal this machine's accounts for the
  // owner's other machines and for teammates, and keep the copies sealed to
  // it. A cloud host draws its owner's accounts the same way.
  void import("./ccPool.js").then(({ startPoolPasses }) =>
    startPoolPasses({
      client: () => syncService.getClient(),
      token: () => readConfig()?.auth_token,
      deviceId: deviceId(),
      configDir: CONFIG_DIR,
      log,
    }),
  );
  // Home mirror (cloud/mirror) in its own process, started after the first
  // minute like the other remote fan-outs; it exits when the mirror is turned
  // off and is retried every minute while it is on.
  mirrorProcess = startMirrorProcess({
    shouldRun: () => !isRemoteDevice() && isCloudMirrorEnabled(readConfig()),
    log: (m) => log(`[MIRROR] ${m}`),
  });
  // Folders the person's repos declare for every machine ([host] data), synced through codecast (dataSync/).
  void import("./dataSync/loop.js")
    .then(({ startDataSyncLoop }) =>
      startDataSyncLoop({
        shouldRun: () => !!readConfig()?.auth_token,
        log: (m) => log(`[DATA-SYNC] ${m}`),
        firstTickMs: 45_000 * bootPacing.fanoutOffsetScale,
      }),
    )
    .catch((err) =>
      log(
        `[DATA-SYNC] did not start: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
  // The opt-in SSH agent bridge (cloud/agentBridge.ts), on the same tick.
  setTimeout(() => {
    maintainAgentBridges().catch(() => {});
  }, 66_000 * bootPacing.fanoutOffsetScale);
  setInterval(() => {
    maintainAgentBridges().catch(() => {});
  }, AGENT_BRIDGE_TICK_MS);
  setTimeout(() => {
    maintainReach().catch(() => {});
  }, 20_000 * bootPacing.fanoutOffsetScale);
  setInterval(() => {
    maintainReach().catch(() => {});
  }, REACH_TICK_MS);
  // Session starts render their stable context from a cache with no network
  // wait; keep the caches recent starts used fresh (stableContext.ts).
  const warmStable = () => {
    warmStableCaches(activeConfig ?? readConfig()).catch(() => {});
  };
  setTimeout(warmStable, 90_000 * bootPacing.fanoutOffsetScale);
  setInterval(warmStable, STABLE_WARM_EVERY_MS);
  // The laptop Chrome link (cloud/browserLink.ts, decision sd-2645): every
  // managed host that is up drives this laptop's Chrome, on by default.
  if (!isRemoteDevice()) {
    void import("./cloud/browserLink.js")
      .then(({ startBrowserLinks }) => {
        browserLinks = startBrowserLinks({
          log: (m, level) => log(m, level),
          firstTickMs: 30_000 * bootPacing.fanoutOffsetScale,
        });
      })
      .catch((err) =>
        log(
          `[BROWSER-LINK] did not start: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
  }
  // The local halves of codecast mods (mods/ext-host-runtime.ts): each in its
  // own QuickJS sandbox, and only while its extension grant is active.
  void import("./mods/ext-host-runtime.js")
    .then(({ startLocalMods }) => {
      localMods = startLocalMods({
        machineId: deviceId(),
        endpoint: () => {
          const c = readConfig();
          return c?.auth_token && c?.convex_url
            ? {
                siteUrl: resolveSiteUrl(c),
                apiToken: c.auth_token,
              }
            : null;
        },
        log: (m) => log(m),
      });
    })
    .catch((err) =>
      log(
        `[MODS] local runner did not start: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
  // Agent logins (remote/agentAuth.ts) on the same cadence: a start backfill,
  // the 30-minute unconditional push, a per-host hash-gated fast tick, and a
  // watch on each source directory filtered to the exact filenames (the
  // whole ~/.codex would fire on codex's SQLite WAL churn).
  setTimeout(() => {
    pushAgentAuthToRemoteHosts("daemon start").catch(() => {});
  }, 64_000 * bootPacing.fanoutOffsetScale);
  // What the Machines page shows about each cloud host this laptop manages.
  if (!isRemoteDevice()) {
    const refreshHosts = () => {
      if (readHosts().some((h) => h.deviceId))
        hostReports()
          .then((r) => r.refresh())
          .catch((err) =>
            log(
              `[HOSTS] report failed: ${err instanceof Error ? err.message : String(err)}`,
            ),
          );
    };
    setTimeout(refreshHosts, 45_000 * bootPacing.fanoutOffsetScale);
    setInterval(refreshHosts, HOST_REPORT_INTERVAL_MS);
  }
  // Live mirrors the web started before this daemon last stopped.
  if (!isRemoteDevice())
    setTimeout(() => {
      liveSyncJobs()
        .then((j) => j.resumeAll())
        .catch((err) =>
          log(
            `[MIRROR] resume failed: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
    }, 20_000 * bootPacing.fanoutOffsetScale);
  setInterval(() => {
    pushAgentAuthToRemoteHosts("periodic").catch(() => {});
  }, REMOTE_CRED_REFRESH_INTERVAL_MS);
  setInterval(() => {
    pushAgentAuthToRemoteHosts("login_changed", { onlyIfChanged: true }).catch(
      () => {},
    );
  }, REMOTE_CRED_CHANGE_TICK_MS);
  if (!isRemoteDevice()) {
    for (const dir of agentAuthWatchDirs(laptopHome())) {
      // fs.watch throws ENOENT for a source dir this laptop lacks (no grok
      // login, say): that is the skip, and it costs no stat on the hot path.
      try {
        fs.watch(dir, (_event, filename) => {
          if (
            typeof filename === "string" &&
            AGENT_AUTH_WATCH_FILES.has(path.basename(filename))
          ) {
            pushAgentAuthToRemoteHosts("login file changed", {
              onlyIfChanged: true,
            }).catch(() => {});
          }
        });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT")
          log(
            `[REMOTE-AUTH] could not watch ${dir}: ${err instanceof Error ? err.message : String(err)}`,
          );
      }
    }
  }
  // Near-instant sync: when the local store file changes (a `cast keys set/rm`, or a
  // web edit the daemon applied), push immediately. fs.watch can double-fire, so the
  // in-flight lock + hash gate keep it to one real push.
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    fs.watch(CONFIG_DIR, (_event, filename) => {
      if (filename === "provider-keys.json") {
        pushProviderKeysToRemoteHosts("store changed", {
          onlyIfChanged: true,
        }).catch(() => {});
      }
    });
  } catch (err) {
    log(
      `[REMOTE-KEYS] could not watch the provider-key store: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // Restore the OAuth refresh gate before the first maintenance tick can read
  // it. Panes that outlived the daemon keep it closed until that tick's
  // reconcile confirms them against tmux; without the seed the daemon would
  // come back believing the machine is idle and rotate the single-use refresh
  // token out from under a running claude (ct-49526).
  // Which pinned sessions hold the keychain grant depends on which profile is
  // the machine's login; the gate asks on every mark.
  setActiveProfileResolver(activeProfileName);
  seedLiveClaudeSessions()
    .then((restored) => {
      if (restored.length)
        log(
          `[CC-AUTH] Restored ${restored.length} live claude session(s) into the refresh gate`,
        );
    })
    .catch(() => {});
  // The gate's 1 to 0 transition: the account those sessions were spending is
  // worth re-reading now, not up to five minutes from now.
  onLiveClaudeDrained(() => {
    maintainCcUsageSnapshots("live claude drained", { force: true }).catch(
      () => {},
    );
  });

  // Keep THIS machine's login from lapsing during idle gaps + propagate a
  // manual /login into its saved profile (primary devices only).
  setTimeout(() => {
    maintainActiveCcToken("daemon start").catch(() => {});
  }, 45_000 * bootPacing.fanoutOffsetScale);
  setInterval(() => {
    maintainActiveCcToken("periodic").catch(() => {});
  }, CC_TOKEN_MAINT_INTERVAL_MS);

  // The fleet store every launched Claude session reads: seeded, kept on the
  // fleet account's current bearer, refreshed ahead of a login's expiry.
  const tendFleetStore = (reason: string) =>
    maintainFleetStore()
      .then((did) => {
        if (!did) return;
        log(`[CC-FLEET] ${did} (${reason})`);
        if (!did.startsWith("cannot")) sendHeartbeat().catch(() => {});
      })
      .catch((err) =>
        log(
          `[CC-FLEET] tick failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
  setTimeout(() => {
    void tendFleetStore("daemon start");
  }, 5_000 * bootPacing.fanoutOffsetScale);
  setInterval(() => {
    void tendFleetStore("periodic");
  }, CC_FLEET_TICK_MS);

  // Per-account usage snapshots for the web's meters + auto-switch decisions.
  setTimeout(() => {
    maintainCcUsageSnapshots("daemon start").catch(() => {});
  }, 75_000 * bootPacing.fanoutOffsetScale);
  setInterval(() => {
    maintainCcUsageSnapshots("periodic").catch(() => {});
  }, CC_USAGE_REFRESH_INTERVAL_MS);
  setTimeout(() => {
    maintainCodexUsageSnapshot("daemon start").catch(() => {});
  }, 75_000 * bootPacing.fanoutOffsetScale);
  setInterval(() => {
    maintainCodexUsageSnapshot("periodic").catch(() => {});
  }, CC_USAGE_REFRESH_INTERVAL_MS);

  // The Codex panes this daemon's predecessor left running. Restored before the
  // first reconcile so a restart comes back knowing which account each pane is
  // on, rather than treating a live fleet as an empty machine (ct-49528).
  seedCodexPanes()
    .then((restored) => {
      if (restored.length > 0) {
        log(
          `[ACCOUNTS] Restored ${restored.length} Codex pane(s) from the account registry`,
        );
      }
    })
    .catch(() => {});

  // Auto-dispatch: detect active plans with bound workflows that haven't started
  const notifiedPlanWorkflows = new Set<string>();
  async function checkPlanAutoDispatch() {
    if (!config.auth_token) return;
    const siteUrl = resolveSiteUrl(config);
    try {
      const resp = await fetch(`${siteUrl}/cli/plans/list`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          api_token: config.auth_token,
          status: "active",
        }),
      });
      const data = (await resp.json()) as any;
      const plans = Array.isArray(data) ? data : data?.plans || [];
      for (const plan of plans) {
        if (
          plan.workflow_id &&
          !plan.workflow_run_id &&
          !notifiedPlanWorkflows.has(plan.short_id)
        ) {
          notifiedPlanWorkflows.add(plan.short_id);
          log(
            `[AUTO-DISPATCH] Plan ${plan.short_id} has workflow ready — start from web UI or: cast workflow run --plan ${plan.short_id}`,
          );
        }
      }
    } catch {}
  }

  setInterval(() => {
    checkPlanAutoDispatch().catch(() => {});
  }, 60_000);

  setInterval(() => {
    collectResourceSnapshot().catch(() => {});
  }, RESOURCE_MONITOR_INTERVAL_MS);

  setInterval(() => {
    governorTick().catch((err) =>
      log(`[GOVERNOR] tick failed: ${String(err)}`, "debug"),
    );
  }, GOVERNOR_SAMPLE_INTERVAL_MS);

  // Re-establish session→pid liveness mapping (esp. for idle sessions that don't
  // write JSONL) so the Sessions page can tell live-idle from dead. Run once
  // shortly after boot so the page recovers fast post-restart, then on a timer.
  setTimeout(() => {
    reconcileSessionLiveness().catch(() => {});
  }, 10_000);
  setInterval(() => {
    void ensureSessionProcess()
      .then((service) => service.reconcileLiveness())
      .catch(() => {});
  }, LIVENESS_RECONCILE_INTERVAL_MS);

  // Send initial heartbeat
  sendHeartbeat().catch(() => {});

  // Start task scheduler
  const taskScheduler = new TaskScheduler({
    syncService,
    config,
    log,
  });
  // A troubled boot holds the first poll back (bootPacing.ts); adoption of a
  // previous daemon's runs and their lease renewal are never held.
  taskScheduler.start({ pollDelayMs: bootPacing.schedulerStartDelayMs });

  const conversationCache = readConversationCache();
  conversationCacheRef = conversationCache;
  const titleCache = readTitleCache();
  setInterval(() => {
    tickHerd(titleCache).catch(() => {});
  }, HERD_TICK_MS);
  const pendingMessages: PendingMessages = {};
  const activeSessions = new Map<string, ActiveSession>();

  // Warm restart: rebuild in-memory caches from surviving tmux sessions.
  // After daemon restart, in-memory caches are lost but tmux sessions survive.
  // We handle three shapes:
  //   1. Resume tmuxes tagged with @codecast_session_id → restore resumeSessionCache.
  //   2. Fresh tmuxes tagged with @codecast_conversation_id → restore startedSessionTmux.
  //   3. Untagged legacy tmuxes → register anyway so user sees them in the sessions UI.
  // Every recovered tmux is registered with managed_sessions so the UI lists it.
  //
  // It runs beside the rest of boot, not before it. Under load the probes took
  // minutes (98s for 8 sessions on 2026-10-17), and delivery subscribed only
  // after them: every restart was a delivery blackout. Delivery does not need
  // these caches to be right, only faster: a session it meets uncached is
  // found by its tmux name and its process, which is how every daemon whose
  // scan failed delivered that day. So a delivery may reach a session first,
  // and an entry it wrote is fresher than the scan's: the scan never
  // overwrites one.
  if (hasTmux())
    void (async () => {
      try {
        const listing = await listEveryServer(
          ["list-sessions", "-F", "#{session_name}"],
          (argv) =>
            _execFileAsync("tmux", argv, {
              timeout: 5000,
              killSignal: "SIGKILL",
              env: TMUX_ENV,
            }),
        );
        if (listing.unanswered.length)
          log(
            `[WARM-RESTART] ${listing.unanswered.length} tmux server(s) did not answer the scan, so their sessions are not recovered here: ${listing.unanswered.join(", ")}`,
          );
        const sessions = listing.stdout.trim().split("\n").filter(Boolean);
        const ccSessions = sessions.filter(isManagedTmuxName);
        let recovered = 0;
        // Bounded-parallel, not sequential: each session costs a process-tree
        // aliveness probe plus four tmux option reads, and a fleet of ~100 managed
        // tmuxes walked one at a time held the rest of boot (watcher, watchdog,
        // delivery subscriptions) for 3-4 minutes on 2026-08-20 — every daemon
        // restart was a multi-minute delivery blackout. `continue` became `return`.
        const recoveredAt = Date.now();
        await runBounded(
          ccSessions,
          bootPacing.reattachConcurrency,
          async (tmuxSession) => {
            try {
              const alive = await tmuxAgentLiveness(tmuxSession);
              if (alive === false) return;

              const [sessionId, tmuxConvId, tmuxAgentType, tmuxProjectPath] =
                await Promise.all([
                  getTmuxSessionOption(tmuxSession, "@codecast_session_id"),
                  getTmuxSessionOption(
                    tmuxSession,
                    "@codecast_conversation_id",
                  ),
                  getTmuxSessionOption(tmuxSession, "@codecast_agent_type"),
                  getTmuxSessionOption(tmuxSession, "@codecast_project_path"),
                ]);

              let recoveredTmuxSession = tmuxSession;
              if (sessionId) {
                const upgradedName = upgradedLegacyResumeTmuxName(
                  tmuxSession,
                  sessionId,
                );
                if (upgradedName) {
                  try {
                    await tmuxExec([
                      "rename-session",
                      "-t",
                      tmuxSession,
                      upgradedName,
                    ]);
                    recoveredTmuxSession = upgradedName;
                    log(
                      `[WARM-RESTART] Renamed collision-prone pane ${tmuxSession} -> ${upgradedName}`,
                    );
                  } catch {}
                }
              }

              if (sessionId) {
                if (!resumeSessionCache.has(sessionId))
                  resumeSessionCache.set(sessionId, recoveredTmuxSession);
                const convId = tmuxConvId || conversationCache[sessionId];
                clearHibernationPark(sessionId, convId || undefined);
                if (syncServiceRef) {
                  syncServiceRef
                    .registerManagedSession(
                      sessionId,
                      process.pid,
                      recoveredTmuxSession,
                      (convId || undefined) as any,
                    )
                    .catch(logConvexFailure);
                  ensureManagedSessionHeartbeat(sessionId);
                }
                recovered++;
                return;
              }

              if (tmuxConvId) {
                const agentType =
                  (tmuxAgentType as StartedSessionInfo["agentType"] | null) ||
                  "claude";
                const cachedSessionId = findCachedSessionIdForConversation(
                  conversationCache,
                  tmuxConvId,
                );
                if (cachedSessionId) {
                  if (!resumeSessionCache.has(cachedSessionId))
                    resumeSessionCache.set(
                      cachedSessionId,
                      recoveredTmuxSession,
                    );
                  if (syncServiceRef) {
                    registerManagedStartedSession(
                      tmuxConvId,
                      cachedSessionId,
                      recoveredTmuxSession,
                    );
                    if (agentType === "codex") {
                      startCodexPermissionPoller(
                        cachedSessionId,
                        recoveredTmuxSession,
                      );
                    }
                  }
                  recovered++;
                  return;
                }
                // The map is persisted: an entry from before this boot is what the
                // scan corrects, one started since is a delivery's and is fresher.
                if (
                  !(
                    (startedSessionTmux.get(tmuxConvId)?.startedAt ?? 0) >=
                    DAEMON_BOOTED_AT
                  )
                ) {
                  startedSessionTmux.set(tmuxConvId, {
                    tmuxSession: recoveredTmuxSession,
                    projectPath: tmuxProjectPath || process.env.HOME || "/tmp",
                    startedAt:
                      await tmuxSessionCreatedAtMs(recoveredTmuxSession),
                    agentType,
                  });
                }
                if (syncServiceRef) {
                  syncServiceRef
                    .registerManagedSession(
                      recoveredTmuxSession,
                      process.pid,
                      recoveredTmuxSession,
                      tmuxConvId as any,
                    )
                    .catch(logConvexFailure);
                  ensureManagedSessionHeartbeat(recoveredTmuxSession);
                }
                recovered++;
                return;
              }

              if (syncServiceRef) {
                syncServiceRef
                  .registerManagedSession(
                    recoveredTmuxSession,
                    process.pid,
                    recoveredTmuxSession,
                  )
                  .catch(logConvexFailure);
                ensureManagedSessionHeartbeat(recoveredTmuxSession);
                recovered++;
              }
            } catch {}
          },
        );
        if (recovered > 0) {
          log(
            `[WARM-RESTART] Recovered ${recovered} live session(s) from tmux in ${Date.now() - recoveredAt}ms`,
          );
          // Scan recovered sessions for undetected interactive prompts, spaced
          // out on a troubled boot (bootPacing.ts) instead of all at once.
          setTimeout(async () => {
            const cache = readConversationCache();
            for (const [sid, tmux] of resumeSessionCache) {
              const convId = cache[sid];
              if (
                convId &&
                !pendingInteractivePrompts.has(sid) &&
                syncServiceRef
              ) {
                checkForInteractivePrompt(
                  tmux + ":0.0",
                  sid,
                  convId,
                  syncServiceRef,
                  0,
                ).catch(() => {});
                if (bootPacing.promptScanSpacingMs > 0)
                  await new Promise<void>((r) =>
                    setTimeout(r, bootPacing.promptScanSpacingMs),
                  );
              }
            }
          }, 10_000);
        }
      } catch (err) {
        log(
          `[WARM-RESTART] tmux scan failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    })();

  // Sync skills to user profile on startup (global + per-project). Every
  // read here is async: the sweep stats a path per segment of every project
  // dir name, which is thousands of stats on a machine with hundreds of
  // projects, and it runs on the same loop the hook server answers from.
  const syncStartupSkills = async () => {
    const globalSkills = await readAvailableSkills();
    if (globalSkills.length > 0) {
      const skillsJson = JSON.stringify(globalSkills);
      log(
        `Startup: syncing ${globalSkills.length} global skills to user profile`,
      );
      syncService
        .setAvailableSkills(undefined as any, skillsJson)
        .then(() => {
          log(`Startup: user-level skills synced`);
        })
        .catch((err) => log(`Startup skills sync error: ${err}`));
    }
    const globalNames = new Set(globalSkills.map((s) => s.name));
    const projectsDir = path.join(
      process.env.HOME || "",
      ".claude",
      "projects",
    );
    const isDir = (p: string): Promise<boolean> =>
      fs.promises.stat(p).then(
        (st) => st.isDirectory(),
        () => false,
      );
    const decodeProjectPath = async (
      dirName: string,
    ): Promise<string | null> => {
      const segments = dirName.replace(/^-/, "").split("-");
      let resolved = "";
      let i = 0;
      while (i < segments.length) {
        let candidate = segments[i];
        i++;
        while (true) {
          const testPath = resolved + "/" + candidate;
          if (i >= segments.length) {
            resolved = testPath;
            break;
          }
          if (await isDir(testPath)) {
            resolved = testPath;
            break;
          }
          candidate += "-" + segments[i];
          i++;
        }
      }
      return (await isDir(resolved)) ? resolved : null;
    };
    try {
      const entries = await fs.promises.readdir(projectsDir);
      for (const entry of entries) {
        const projectPath = await decodeProjectPath(entry);
        if (!projectPath) continue;
        const hasCommands = await isDir(
          path.join(projectPath, ".claude", "commands"),
        );
        const hasSkills = await isDir(
          path.join(projectPath, ".claude", "skills"),
        );
        if (!hasCommands && !hasSkills) continue;
        const allSkills = await readAvailableSkills(projectPath);
        const projectOnly = allSkills.filter((s) => !globalNames.has(s.name));
        if (projectOnly.length > 0) {
          log(
            `Startup: syncing ${projectOnly.length} project skills for ${path.basename(projectPath)}`,
          );
          syncService
            .setAvailableSkills(
              undefined as any,
              JSON.stringify(projectOnly),
              projectPath,
            )
            .catch(logConvexFailure);
        }
      }
    } catch {}
  };
  void afterWorkerActivation(() => {
    setImmediate(() => {
      if (shutdownRun) return;
      void syncStartupSkills().catch((err) =>
        logError(
          "Startup skills scan failed",
          err instanceof Error ? err : new Error(String(err)),
        ),
      );
    });
  });

  const transcriptRetry = await import("@codecast/transcript-ingest").then(
    ({ startTranscriptRetry }) =>
      startTranscriptRetry({
        queue: {
          initialDelayMs: 3000,
          maxDelayMs: 60000,
          maxAttempts: 15,
          concurrency: 12,
          persistPath: `${CONFIG_DIR}/retry-queue.json`,
          droppedPath: `${CONFIG_DIR}/dropped-operations.json`,
          onLog: (message, level) => log(message, level || "info"),
          onEnqueue: () => updateState(),
          refusesSession: isSessionRefusal,
        },
        execute: (op) => executeRetryOperation(op, transcriptDeps),
      }),
  );
  if (bootStop.stopped(() => transcriptRetry.dispose())) return;
  boot.transcriptRetry = transcriptRetry;
  const retryQueue = transcriptRetry.queue;
  retryQueueRef = retryQueue;

  const updateState = () => {
    const health = retryQueue.getHealth();
    saveDaemonState({
      lastSyncTime: Date.now(),
      pendingQueueSize: health.pending,
      // Honest backlog summary for `cast status` so "synced" stops lying while
      // messages sit in the retry queue. One cheap pass over the queued ops.
      pendingSyncMessages: health.messages,
      pendingSyncConversations: health.conversations,
      pendingSyncOldestMs: health.oldestPendingMs,
      pendingSyncNoProgressMs: health.noProgressMs,
    });
  };
  const transcriptDeps: TranscriptSyncDeps = {
    config,
    syncService,
    conversationCache,
    retryQueue,
    pendingMessages,
    titleCache,
    updateState,
  };

  retryQueue.start();

  // Ingest a dynamic-workflow run from its on-disk snapshot (<session>/workflows/wf_<id>.json).
  // The snapshot is a complete materialized run model, so we map it straight into workflow_runs
  // via the same /cli HTTP channel the routine/graph runner uses — no transcript parsing.
  async function processWorkflowSnapshot(
    filePath: string,
    sessionId: string,
    runId: string,
    projectPath: string,
  ): Promise<void> {
    try {
      const raw = await fs.promises.readFile(filePath, "utf8");
      if (!raw.trim()) return;
      const snap = JSON.parse(raw) as {
        workflowName?: string;
        status?: string;
        phases?: Array<{ title: string; detail?: string }>;
        workflowProgress?: Array<{
          type: string;
          agentId?: string;
          label?: string;
          phaseTitle?: string;
          state?: string;
          tokens?: number;
          durationMs?: number;
          startedAt?: number;
          resultPreview?: string;
          lastToolName?: string;
          lastToolSummary?: string;
        }>;
        totalTokens?: number;
        agentCount?: number;
        startTime?: number;
      };
      const agents = (snap.workflowProgress || [])
        .filter((e) => e.type === "workflow_agent" && e.agentId)
        .map((e) => ({
          agent_id: e.agentId!,
          label: e.label,
          phase: e.phaseTitle,
          state: e.state || "pending",
          tokens: e.tokens,
          duration_ms: e.durationMs,
          started_at: e.startedAt,
          result_preview: e.resultPreview,
          last_tool_name: e.lastToolName,
          last_tool_summary: e.lastToolSummary,
        }));
      await postWorkflowRunIngest({
        external_run_id: runId,
        hostDir: path.dirname(path.dirname(filePath)),
        session_id: sessionId,
        project_path: projectPath,
        workflow_name: snap.workflowName || "workflow",
        status: snap.status || "running",
        phases: snap.phases || [],
        agents,
        total_tokens: snap.totalTokens,
        agent_count: snap.agentCount ?? agents.length,
        started_at: snap.startTime,
      });
    } catch (err) {
      logError(`processWorkflowSnapshot failed for ${runId}`, err as Error);
    }
  }

  // Shared /cli ingest channel for both snapshot shapes (completion file and
  // the journal-derived live model below).
  async function postWorkflowRunIngest({
    hostDir,
    ...payload
  }: {
    external_run_id: string;
    hostDir: string;
    session_id: string;
    project_path?: string;
    workflow_name: string;
    status: string;
    phases: Array<{ title: string; detail?: string }>;
    agents: Array<Record<string, unknown>>;
    total_tokens?: number;
    agent_count?: number;
    started_at?: number;
  }): Promise<void> {
    const siteUrl = resolveSiteUrl(config);
    const token = config.auth_token;
    if (!siteUrl || !token) return;
    // With the run's script as a graph until the server holds it (flows used in sessions); lazy: it stays off the boot graph.
    const { resp, respText, ok } = await (
      await import("./workflowRunGraph.js")
    ).postWorkflowIngest(
      `${siteUrl}/cli/workflow-runs/ingest`,
      token,
      hostDir,
      payload,
    );
    log(
      `Workflow snapshot ${ok ? "synced" : `FAILED(${resp.status}) ${respText.slice(0, 120)}`}: ${payload.external_run_id} (${payload.agents.length} agents, ${payload.status})`,
    );
  }

  // A dynamic-workflow run writes its materialized snapshot (workflows/wf_<id>.json)
  // only when it COMPLETES. While it runs, the only on-disk record is under
  // subagents/workflows/<runId>/ — the agent transcripts plus a journal of
  // started/result entries per agentId. Without a mid-run ingest the run row is
  // born already-completed, so no surface can ever say a workflow is RUNNING —
  // the "session looks idle while 19 agents work" hole (jx70xxy, ct-43094).
  // Derive a running model from the journal whenever an agent transcript under
  // the run dir changes, debounced per run; the completion snapshot later
  // overwrites it with the full model (tokens, previews, phases).
  const liveWorkflowIngestAt = new Map<string, number>();
  const LIVE_WORKFLOW_INGEST_INTERVAL_MS = 30_000;

  function liveWorkflowRunFromPath(
    filePath: string,
  ): { runDir: string; runId: string; hostSessionId: string } | undefined {
    const parts = filePath.split(path.sep);
    // .../<hostSession>/subagents/workflows/<wf_runId>/agent-<id>.jsonl
    if (parts.length < 5) return undefined;
    const [hostSessionId, subagents, workflows, runId, file] = parts.slice(-5);
    if (
      subagents !== "subagents" ||
      workflows !== "workflows" ||
      !runId.startsWith("wf_")
    )
      return undefined;
    if (!file.startsWith("agent-") || !file.endsWith(".jsonl"))
      return undefined;
    return { runDir: path.dirname(filePath), runId, hostSessionId };
  }

  // Runs this daemon has reported as running, so the host-gone sweep below can
  // close the ones whose process died: a run lives inside its agent process,
  // and a dead process writes no completion snapshot and sends no
  // notification, so without the sweep its row (and the host card's
  // "waiting on the fleet" bar) says running forever.
  const liveWorkflowRuns = new Map<
    string,
    { runDir: string; hostSessionId: string; projectPath: string }
  >();

  async function ingestLiveWorkflowRun(
    runDir: string,
    runId: string,
    hostSessionId: string,
    projectPath: string,
    opts?: { hostGone?: boolean },
  ): Promise<void> {
    const now = Date.now();
    if (
      !opts?.hostGone &&
      now - (liveWorkflowIngestAt.get(runId) ?? 0) <
        LIVE_WORKFLOW_INGEST_INTERVAL_MS
    )
      return;
    liveWorkflowIngestAt.set(runId, now);
    try {
      const hostDir = path.resolve(runDir, "..", "..", "..");
      const journalPath = path.join(runDir, "journal.jsonl");
      const journalMtime = (await fs.promises.stat(journalPath)).mtimeMs;
      // A completion snapshot is the authoritative model unless the run was
      // resumed after it (stop and resume keep the run id).
      const snapshotMtime = await fs.promises
        .stat(path.join(hostDir, "workflows", `${runId}.json`))
        .then(
          (st) => st.mtimeMs,
          () => undefined,
        );
      if (snapshotIsCurrent(snapshotMtime, journalMtime)) {
        liveWorkflowRuns.delete(runId);
        return;
      }
      let agents = parseWorkflowJournal(
        await fs.promises.readFile(journalPath, "utf8"),
      );
      // After a resume, an attempt the stop cut off stays open in the journal
      // until the script reaches its key again; it is not running.
      if (snapshotMtime !== undefined) {
        const cutOff = new Set<string>();
        for (const a of agents) {
          if (a.state !== "running") continue;
          const mtime = await fs.promises
            .stat(path.join(runDir, `agent-${a.agent_id}.jsonl`))
            .then(
              (st) => st.mtimeMs,
              () => 0,
            );
          if (snapshotIsCurrent(snapshotMtime, mtime)) cutOff.add(a.agent_id);
        }
        agents = agents.filter((a) => !cutOff.has(a.agent_id));
      }
      if (agents.length === 0) return;
      // The script file is named <workflowName>-<runId>.js — the only mid-run
      // source of the run's human name.
      let workflowName = "workflow";
      try {
        const hit = (
          await fs.promises.readdir(path.join(hostDir, "workflows", "scripts"))
        ).find((f) => f.endsWith(`-${runId}.js`));
        if (hit) workflowName = hit.slice(0, -`-${runId}.js`.length);
      } catch {}
      if (opts?.hostGone) liveWorkflowRuns.delete(runId);
      else liveWorkflowRuns.set(runId, { runDir, hostSessionId, projectPath });
      await postWorkflowRunIngest({
        external_run_id: runId,
        hostDir,
        session_id: hostSessionId,
        project_path: projectPath,
        workflow_name: workflowName,
        // The runtime's word for a run that stopped without finishing.
        status: opts?.hostGone ? "killed" : "running",
        phases: [],
        agents: opts?.hostGone
          ? agents.map((a) =>
              a.state === "running" ? { ...a, state: "failed" } : a,
            )
          : agents,
        agent_count: agents.length,
      });
    } catch (err) {
      logError(`ingestLiveWorkflowRun failed for ${runId}`, err as Error);
    }
  }

  async function sweepGoneWorkflowHosts(): Promise<void> {
    if (liveWorkflowRuns.size === 0) return;
    ensureProcessSnapshotFresh();
    const now = Date.now();
    for (const [runId, run] of [...liveWorkflowRuns]) {
      const lastActivityMs = await workflowRunLastActivity(run.runDir).catch(
        () => 0,
      );
      const reg = registryRegistrationFor(run.hostSessionId) as {
        pid?: unknown;
      } | null;
      const hostPid = typeof reg?.pid === "number" ? reg.pid : undefined;
      if (
        !workflowHostGone({
          now,
          lastActivityMs,
          hostPid,
          procs: processSnapshot?.procs,
        })
      )
        continue;
      log(
        `[WORKFLOW] ${runId} host ${run.hostSessionId.slice(0, 8)} (pid ${hostPid}) is gone; closing the run`,
      );
      await ingestLiveWorkflowRun(
        run.runDir,
        runId,
        run.hostSessionId,
        run.projectPath,
        { hostGone: true },
      );
    }
  }

  // Runs that were live when this daemon (re)started are seen again only when
  // an agent writes, which a dead host never does. Seed the sweep from disk
  // once: every run dir touched in the last few days without a current
  // completion snapshot.
  async function seedLiveWorkflowRuns(): Promise<void> {
    const projectsDir = path.join(
      process.env.HOME || "",
      ".claude",
      "projects",
    );
    const cutoff = Date.now() - 3 * 24 * 60 * 60_000;
    for (const slug of await fs.promises
      .readdir(projectsDir)
      .catch(() => [] as string[])) {
      const projectDir = path.join(projectsDir, slug);
      for (const hostSessionId of await fs.promises
        .readdir(projectDir)
        .catch(() => [] as string[])) {
        const runsDir = path.join(
          projectDir,
          hostSessionId,
          "subagents",
          "workflows",
        );
        for (const runId of await fs.promises
          .readdir(runsDir)
          .catch(() => [] as string[])) {
          if (!runId.startsWith("wf_") || liveWorkflowRuns.has(runId)) continue;
          const runDir = path.join(runsDir, runId);
          const journalMtime = await fs.promises
            .stat(path.join(runDir, "journal.jsonl"))
            .then(
              (st) => st.mtimeMs,
              () => 0,
            );
          if (journalMtime < cutoff) continue;
          const snapshotMtime = await fs.promises
            .stat(
              path.join(
                projectDir,
                hostSessionId,
                "workflows",
                `${runId}.json`,
              ),
            )
            .then(
              (st) => st.mtimeMs,
              () => undefined,
            );
          if (snapshotIsCurrent(snapshotMtime, journalMtime)) continue;
          const projectPath = resolveTranscriptProjectPath(
            path.join(projectDir, `${hostSessionId}.jsonl`),
            slug,
          );
          liveWorkflowRuns.set(runId, { runDir, hostSessionId, projectPath });
        }
      }
    }
  }
  void seedLiveWorkflowRuns().catch((err) =>
    logError("seedLiveWorkflowRuns failed", err as Error),
  );
  setInterval(() => {
    void sweepGoneWorkflowHosts().catch((err) =>
      logError("sweepGoneWorkflowHosts failed", err as Error),
    );
  }, 60_000);
  setInterval(() => {
    void resumeOrphanedWorkflowRuns().catch((err) =>
      logError("resumeOrphanedWorkflowRuns failed", err as Error),
    );
  }, WORKFLOW_RESUME_TICK_MS);
  // Shared and line checkouts follow their upstream, with or without a session (runLevelSweep).
  setInterval(() => {
    void runLevelSweep();
  }, LEVEL_SWEEP_INTERVAL_MS);
  // Moments (learning-loop.md LL7): a machine that published a product's
  // extractors claims what is due and runs them in the product's checkout.
  setInterval(() => {
    void import("./momentsHost.js")
      .then(({ daemonMomentsTick }) =>
        daemonMomentsTick({
          siteUrl: getSiteUrl(),
          token: getAuthToken(),
          deviceId: deviceId(),
          log,
        }),
      )
      .catch((err) => logError("moments tick failed", err as Error));
  }, 60_000);
  // Agent reviews (agentReviewsHost.ts): a machine a person set to run reviews
  // claims queued ones into its free slots and runs each in the dry-run harness.
  setInterval(() => {
    void import("./agentReviewsHost.js")
      .then(({ daemonReviewsTick }) =>
        daemonReviewsTick({
          siteUrl: getSiteUrl(),
          token: getAuthToken(),
          deviceId: deviceId(),
          log,
        }),
      )
      .catch((err) => logError("reviews tick failed", err as Error));
  }, 30_000);

  const transcriptHandoffHost = createTranscriptHandoffHost(transcriptDeps, {
    onWorkflowSnapshot: (filePath, sessionId, workflowRunId, projectPath) => {
      void processWorkflowSnapshot(
        filePath,
        sessionId,
        workflowRunId,
        projectPath,
      );
    },
    onLiveWorkflowFile: (filePath, projectPath) => {
      const liveWf = liveWorkflowRunFromPath(filePath);
      if (liveWf) {
        void ingestLiveWorkflowRun(
          liveWf.runDir,
          liveWf.runId,
          liveWf.hostSessionId,
          projectPath,
        );
      }
    },
  });
  await ingestLifecycle.start(transcriptHandoffHost);
  if (bootStop.stopped()) return;

  const watcher = new SessionWatcher();
  boot.watcher = watcher;

  watcher.on("ready", () => {
    log(`Session watcher ready (${watcher.roots().join(", ")})`);
  });

  watcher.on("session", (event: SessionEvent) => {
    ingestLifecycle.service?.handleClaudeSessionEvent(event);
  });

  watcher.on("error", (error: Error) => {
    logError("Watcher error", error);
  });

  void afterWorkerActivation(() => watcher.start());

  claudeCloudRef = new ClaudeCloudWatcher({
    resolveRepoDir: resolveLocalRepoFor,
    log,
  });
  claudeCloudRef.on("session", (event: SessionEvent) => {
    ingestLifecycle.service?.handleClaudeSessionEvent(event);
  });
  claudeCloudRef.on("error", (error: Error) =>
    log(`Claude cloud poll failed: ${error.message}`),
  );
  applyClaudeCloudSync(config.claude_cloud_sync !== false);

  // Agent status hook file watcher. One recursive watch on the directory,
  // not a watch per status file: under bun on macOS every fs.watch rebuilds
  // the process's FSEvents stream under the lock the JS thread needs, and
  // this directory holds a file per session (244 on 2026-09-15, ~200ms
  // each while fseventsd is busy). The per-file probe debounce is what
  // awaitWriteFinish gave: a write in progress keeps resetting it, and the
  // read runs once the file has been quiet.
  fs.mkdirSync(AGENT_STATUS_DIR, { recursive: true });
  const statusWatcher = new RecursiveWatcher({
    path: AGENT_STATUS_DIR,
    filter: () => true,
    maxDepth: 1,
    debounceMs: 50,
    callback: (filePath, eventType) => {
      if (eventType !== "unlink") handleStatusFile(filePath);
    },
  });
  boot.statusWatcher = statusWatcher;
  statusWatcher.on("error", (error: Error) =>
    logError("Status watcher error", error),
  );
  statusWatcher.start();
  startCapabilitySourceWatcher(process.env.HOME || require("os").homedir());

  // Process existing status files on startup (chokidar ignoreInitial skips
  // them). A live hook that lands first wins: the ts guards in
  // handleStatusData drop a replayed record older than it.
  //
  // The spools go first and in write order: they hold every status the hook
  // could not push while the handler was down, and the single-status files
  // below hold only the newest of them, so replaying history then latest is
  // the order the ts guards expect (ct-49531).
  const statusReplayed = drainAllStatusSpools<HookStatusData>(AGENT_STATUS_DIR)
    .then((spooled) => {
      for (const { sessionId, records } of spooled) {
        for (const data of records) handleStatusData(sessionId, data);
      }
    })
    .catch(() => {})
    .then(() =>
      readAgentStatusFiles().then((files) => {
        for (const f of files)
          if (f.data) handleStatusData(f.sessionId, f.data, f.filePath);
      }),
    )
    .catch(() => {});

  // The hook record carries transcript_path only on a permission prompt, so
  // the transcript comes from the session file index (a map lookup; staleOk
  // keeps a miss from walking on the hook path). A transcript younger than
  // the index still syncs through the watcher; only the hook's piggyback
  // re-read waits for the next index refresh.
  function claudeTranscriptFor(sessionId: string): string | undefined {
    const file = findSessionFile(sessionId, { staleOk: true });
    return file?.agentType === "claude" ? file.path : undefined;
  }

  /** A subagent's transcript: beside its parent's under <parent>/subagents/,
   *  else wherever the index has it (a workflow's agents sit a level deeper). */
  function handleStatusData(
    sessionId: string,
    data: HookStatusData,
    filePath?: string,
    opts?: { primed?: boolean; tail?: string | null },
  ): boolean | undefined {
    try {
      if (!data.status || !data.ts) return;

      // Which launch is speaking (ct-49532). Both transports land here — the
      // live push and the replayed status file — so this is the one place the
      // fence has to hold. The re-entry from the idle hop below carries the
      // same record, and re-admitting it is free: the verdict is a lookup.
      if (!admitHookPost(sessionId, data)) return;

      const convId = conversationCache[sessionId];
      if (!convId) return;

      const prev = lastHookStatus.get(sessionId);
      if (prev && prev.ts > data.ts) return;
      if (
        prev &&
        prev.ts === data.ts &&
        prev.status === data.status &&
        !!prev.session_boundary === !!data.session_boundary
      )
        return;

      // The turn claim (turnClaims.ts): opened by the turn's first mid-turn
      // status, released by its end. Applied here, before the idle settle
      // below re-enters asynchronously, so a Stop replayed at boot has
      // released its claim by the time the first recovery pass runs. Every
      // settle of an idle (idle, waiting, a verdict) releases alike, and a
      // phantom permission prompt rewritten to working opens alike.
      // Its own guard: a ledger that cannot be written (a full disk) must not
      // cost the status post everything below it.
      try {
        turnClaims().apply(sessionId, convId, data.status, {
          sessionBoundary: !!data.session_boundary,
          turnEnded: !!data.turn_completed_at,
          at: data.ts * 1000,
        });
      } catch (err) {
        log(
          `[turn-claims] could not record ${data.status} for ${sessionId.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`,
          "warn",
        );
      }
      observedDeadPanes.delete(sessionId);

      // The Stop hook is the only event that names the end of a lead turn.
      // Stamp it before the settle resolution below can turn this "idle" into
      // a "waiting" whose status then stops moving (ct-49533).
      // "thinking" is UserPromptSubmit: the start of a turn, and a rewind's boundary.
      // Live posts only: a status file replayed at boot is a turn already under way.
      if (
        data.status === "thinking" &&
        !filePath &&
        (!prev || prev.ts !== data.ts)
      )
        requestPromptSnapshot(sessionId);
      if (data.turn_completed_at) {
        markTurnCompleted(sessionId, data.turn_completed_at * 1000);
        // The tree at the end of this turn, recorded off the loop (see
        // requestTurnSnapshot): the transcript knows the tool edits, the
        // snapshot knows what the shell and the person did to the files.
        if (!prev || (prev.turn_completed_at ?? 0) !== data.turn_completed_at)
          requestTurnSnapshot(sessionId, data.turn_completed_at * 1000);
      }

      if (
        deferHibernationHookStop(sessionId, data.status, () =>
          handleStatusData(sessionId, data, filePath, opts),
        )
      )
        return;

      // A live hook (no filePath) primes at the front of the queue: after a
      // restart the boot replay queues every cold transcript, and a Stop
      // hook's settle must not wait behind the fleet while lastHookStatus
      // still says working.
      const primeOpts = { front: !filePath };

      // The idle settle below scans the transcript for open background tasks
      // and reads its tail. For a claude transcript nobody primed yet (a Stop
      // hook landing right after a restart) that scan read the whole file on
      // the loop, 1.4s seen at boot, and the tail read is 64KB on every
      // settle. Prime and read the tail off the loop first and re-enter once;
      // the ts guards above drop this idle if a newer status landed
      // meanwhile, and the persist keeps the on disk record equal to what
      // lastHookStatus holds.
      if (data.status === "idle" && !opts?.primed && !data.session_boundary) {
        const transcript = hookTranscriptFor(sessionId, data);
        if (transcript) {
          const settle = data;
          void primeOpenTaskScan(transcript, sessionId, primeOpts)
            .then(() => readFileTailAsync(transcript))
            .catch((): string | null => null)
            .then((tail) => {
              handleStatusData(sessionId, settle, filePath, {
                primed: true,
                tail,
              });
              if (!filePath) persistHookStatus(sessionId, settle);
            });
          return true;
        }
      }

      // In bypassPermissions mode, Claude Code still emits permission_prompt
      // Notification events for tools it auto-approves. Those notifications do
      // not pause the agent — no real block exists. Treating them as
      // permission_blocked spawns a phantom Approve/Deny dialog in the web UI
      // that has no way to resolve, because the agent has already moved on.
      // The Notification event doesn't carry permission_mode, so fall back to
      // the last mode we observed for this session.
      //
      // EXCEPT while an AskUserQuestion block is open (classifyBypassBlock tracks it):
      // those follow-up Notifications are context-free (no tool name) and look identical
      // to a phantom here, but the agent really IS waiting. Suppressing them downgrades
      // the honest "waiting for input" status to "working" and the web falls behind for
      // the whole wait — worst for raw-iTerm sessions, where the question can't be
      // scraped from a pane or read from the buffered JSONL until it's answered.
      const inheritedMode = data.permission_mode || prev?.permission_mode;
      const opensQuestionWait =
        data.status === "permission_blocked" &&
        (data.message || "").startsWith("AskUserQuestion");
      if (opensQuestionWait && !awaitingAskUserQuestion.has(sessionId)) {
        const before = lastSentAgentStatus.get(sessionId);
        if (before && ACTIVE_AGENT_STATUSES.has(before))
          preAskUserQuestionStatus.set(sessionId, before);
      } else if (data.status && data.status !== "permission_blocked") {
        preAskUserQuestionStatus.delete(sessionId);
      }
      if (
        classifyBypassBlock(
          awaitingAskUserQuestion,
          sessionId,
          data.status,
          inheritedMode,
          data.message,
          openPermissionDialogs,
          data.dialog,
        ).suppress
      ) {
        log(
          `Suppressing phantom permission_blocked in bypassPermissions mode for session ${sessionId.slice(0, 8)}`,
        );
        data = { ...data, status: "working" };
      }

      // A finished turn with open background work (run_in_background command,
      // Monitor) is "waiting", not "idle": the harness will re-invoke the agent
      // when the task ends, so the ball is not in the user's court and the
      // session must not route into needs-input.
      //
      // A session boundary is exempt: no turn ended, so there is no verdict to
      // derive and no open-task report to publish — and the transcript scan a
      // resume would otherwise pay for is pure waste.
      // The Stop hook names its transcript; the settle reads that one, and the
      // index learns it so the pane and heartbeat reconciles agree.
      if (data.status === "idle" && !data.session_boundary) {
        const known = hookTranscriptFor(sessionId, data);
        const transcript: SessionFileInfo | undefined = known
          ? { path: known, agentType: "claude" }
          : undefined;
        if (transcript) learnSessionFile(sessionId, transcript);
        const settled = resolveTurnEndStatus(sessionId, transcript, opts?.tail);
        if (settled !== "idle") data = { ...data, status: settled };
      }

      const statusChanged = !prev || prev.status !== data.status;
      const modeChanged =
        data.permission_mode &&
        (!prev || prev.permission_mode !== data.permission_mode);
      // The KIND of the settle can move while its status does not: a boundary
      // idle followed by a real idle, or two turns of a background-task session
      // that both settle as "waiting". Both must reach the server, or the real
      // settle inherits the boundary's exemption and the second turn never
      // announces (ct-49533).
      const settleKindChanged =
        !!prev?.session_boundary !== !!data.session_boundary ||
        (prev?.turn_completed_at ?? 0) !== (data.turn_completed_at ?? 0);
      // Keep the open task scan offset at the turn's edge while the agent
      // works (one stat when warm; the read runs under the prime semaphore),
      // so the Stop hook's sync scan covers only the turn's delta.
      if (statusChanged && data.status !== "idle") {
        const transcript = claudeTranscriptFor(sessionId);
        if (transcript)
          void primeOpenTaskScan(transcript, sessionId, primeOpts);
      }
      // Notification events don't carry permission_mode; preserve the last
      // observed mode so subsequent bypass-mode suppression stays correct.
      if (!data.permission_mode && prev?.permission_mode) {
        data = { ...data, permission_mode: prev.permission_mode };
      }
      lastHookStatus.set(sessionId, data);

      if (
        data.status === "compacting" ||
        data.status === "thinking" ||
        data.status === "stopped"
      ) {
        const existingTimer = idleTimers.get(sessionId);
        if (existingTimer) {
          clearTimeout(existingTimer);
          idleTimers.delete(sessionId);
        }
      }

      publishHookStatus(
        syncService,
        convId,
        sessionId,
        data,
        statusChanged,
        !!modeChanged,
        settleKindChanged,
      );
      if (statusChanged || modeChanged || settleKindChanged) {
        log(
          `Hook status: ${data.status}${data.permission_mode ? ` mode=${data.permission_mode}` : ""} for session ${sessionId.slice(0, 8)}`,
        );
      }

      // The status file is this transport's copy of a settle that has now been
      // published; the completion itself belongs to publishHookStatus, behind
      // the hibernation defer.
      if (data.status === "stopped" && statusChanged && filePath) {
        try {
          fs.unlinkSync(filePath);
        } catch {}
      }
    } catch {}
  }

  function handleStatusFile(filePath: string) {
    if (filePath.endsWith(SPOOL_EXT)) {
      handleStatusSpoolFile(filePath);
      return;
    }
    const sessionId = path.basename(filePath, ".json");
    if (!sessionId || !filePath.endsWith(".json")) return;
    fs.promises
      .readFile(filePath, "utf-8")
      .then((raw) =>
        handleStatusData(
          sessionId,
          normalizeHookStatus(JSON.parse(raw) as HookStatusWire),
          filePath,
        ),
      )
      .catch(() => {});
  }

  // One session's spool. Every line is a status the hook could not push, so
  // they replay in the order they were written and the drain truncates behind
  // itself — the same funnel as a pushed status, only late (ct-49531). No
  // filePath is passed: it names the spool, not the session's status file,
  // and handleStatusData would unlink it on a settle.
  function handleStatusSpoolFile(filePath: string) {
    const sessionId = path.basename(filePath, SPOOL_EXT);
    if (!sessionId) return;
    drainStatusSpool<HookStatusData>(filePath)
      .then((records) => {
        for (const data of records) handleStatusData(sessionId, data);
      })
      .catch(() => {});
  }

  // Persist the normalized record (with inherited permission_mode) so a
  // daemon restart can correctly classify cached permission_blocked events
  // from sessions running in bypassPermissions mode. queueAgentStatusWrite is
  // the one ordered writer for this directory.
  function persistHookStatus(sessionId: string, data: HookStatusData): void {
    queueAgentStatusWrite(
      sessionId,
      () => lastHookStatus.get(sessionId) || data,
    );
  }

  // The instant push path is now live (the file watcher above is the
  // fallback). The server has been listening since early boot; this is the
  // handler it was warming for.
  // Which transcript a hook event may schedule. The post carries the path it
  // was handed, and that path decides which file gets read and attributed to
  // this session — so it is believed only when it names this session's own
  // transcript. Claude Code writes <sessionId>.jsonl, which is also how the
  // daemon recovers a session id from a transcript, so no real hook is turned
  // away. Anything else falls back to what the session file index knows.
  function hookTranscriptFor(
    sessionId: string,
    data: HookStatusData,
  ): string | undefined {
    const supplied = data.transcript_path;
    if (supplied) {
      if (path.basename(supplied) === `${sessionId}.jsonl`) return supplied;
      log(
        `[HOOK] ignored transcript_path for ${shortId(sessionId)}: it does not name that session's transcript`,
      );
    }
    return claudeTranscriptFor(sessionId);
  }

  // The Claude SDK backend (claudeSdk/backend.ts). Its sessions take the paths
  // a hook post takes: activity goes through the status sink a hook post feeds,
  // and a canUseTool prompt opens the same web card and waits in the same
  // waiter the PermissionRequest hook does, whose decision is the shape
  // canUseTool returns. The status hook stands down in these sessions
  // (CODECAST_SDK_SESSION), so nothing is reported twice.
  claudeSdkBackend = new ClaudeSdkBackend({
    log: (line) => log(line),
    castArgv: () => {
      const { cmd, prefixArgs } = resolveCastInvocation();
      return [cmd, ...prefixArgs];
    },
    // A Claude account pin is Claude's; a Grok host carries only its provider keys.
    shellPrefix: (account, agent) =>
      agent === "grok"
        ? providerKeySourcePrefix("grok", CONFIG_DIR)
        : `${launchAccountPrefix(account, log).prefix}${providerKeySourcePrefix("claude", CONFIG_DIR)}`,
    activity: (convId, sessionId, a, launchToken) => {
      const spec = claudeSdkBackend?.specFor(convId);
      const cwd = spec?.cwd;
      const transcriptPath =
        spec?.agent === "grok"
          ? findSessionFile(sessionId, { staleOk: true })?.path
          : (claudeTranscriptFor(sessionId) ??
            (cwd
              ? path.join(
                  os.homedir(),
                  ".claude",
                  "projects",
                  claudeProjectDirName(cwd),
                  `${sessionId}.jsonl`,
                )
              : undefined));
      hookStatusGate.deliver(
        sessionId,
        normalizeHookStatus({
          status: a.status,
          ts: a.ts,
          ...(a.permissionMode && {
            permission_mode: a.permissionMode as PermissionMode,
          }),
          ...(a.message && { message: a.message }),
          ...(a.sessionBoundary && { session_boundary: true }),
          ...(a.dialog && { dialog: true }),
          ...(a.turnCompletedAt && {
            turn_completed_at: a.turnCompletedAt,
            ...(transcriptPath && { transcript_path: transcriptPath }),
          }),
          ...(launchToken && { launch_token: launchToken }),
        }),
      );
    },
    prepareApproval: async (spec, attached) =>
      (await import("./execution/sdk-approval-host.js")).prepareSdkApproval(
        syncService,
        spec,
        attached,
      ),
    endApproval: async (spec) =>
      (await import("./execution/sdk-approval-host.js")).endSdkApproval(spec),
    permission: async (convId, _sessionId, request, settled) => {
      const { requestHostedApproval } =
        await import("./claudeSdk/approval-hook.js");
      return requestHostedApproval(
        claudeSdkBackend?.specFor(convId),
        request,
        settled,
      );
    },
    turnError: (convId, sessionId, err) =>
      log(
        `[claude-sdk] turn for ${shortId(sessionId)} ended on ${err.kind}: ${err.message.slice(0, 200)}`,
      ),
    resumeAccount: async (convId, saved) => {
      // The same answer the tmux resume asks for (buildClaudeResumeCommand).
      const pin = await syncService.pinForResume(convId).catch(() => null);
      return pin ? (pin.cc_account ?? undefined) : saved;
    },
    mayResume: async (convId, sessionId, userInitiated) =>
      !backendSwitchHeld(convId, sessionId) &&
      resumeAllowed(
        sessionId,
        convId,
        userInitiated ? { userInitiated: true } : undefined,
      ),
    transcriptExists: (sessionId, cwd, agent) =>
      agent === "grok"
        ? findSessionFile(sessionId, { staleOk: true })?.agentType === "grok"
        : !!claudeTranscriptFor(sessionId) ||
          fs.existsSync(
            path.join(
              os.homedir(),
              ".claude",
              "projects",
              claudeProjectDirName(cwd),
              `${sessionId}.jsonl`,
            ),
          ),
    sessionChanged: (convId, _previous, next) => {
      const cwd = claudeSdkBackend?.specFor(convId)?.cwd;
      if (cwd)
        void bindSdkSession(convId, next, cwd).catch((err) =>
          log(
            `[claude-sdk] rebind failed: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
    },
    resumed: (convId, sessionId) => {
      const cwd = claudeSdkBackend?.specFor(convId)?.cwd;
      if (cwd)
        void bindSdkSession(convId, sessionId, cwd).catch((err) =>
          log(
            `[claude-sdk] rebind after resume failed: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
    },
    resumeModelEffort: (sessionId, cwd) => {
      const file =
        claudeTranscriptFor(sessionId) ??
        path.join(
          os.homedir(),
          ".claude",
          "projects",
          claudeProjectDirName(cwd),
          `${sessionId}.jsonl`,
        );
      const split = (flag: string) =>
        flag.trim() ? flag.trim().split(/\s+/).slice(0, 2) : [];
      try {
        return {
          model: split(resumeModelFlagFromFile(file, "")),
          effort: split(resumeEffortFlagFromFile(file, "")),
        };
      } catch {
        return { model: [], effort: [] };
      }
    },
    stopped: (convId, sessionId, reason, abandonedCards = []) => {
      log(
        `[claude-sdk] session ${shortId(sessionId)} stopped (${reason}); ${turnClaims().get(sessionId) ? "it was mid-turn, so the turn claim pass continues it" : "the next message resumes it"}`,
      );
      for (const id of abandonedCards)
        syncService.cancelPermissionRequest(id).catch(() => {});
      stopManagedSessionHeartbeat(sessionId);
      sendAgentStatus(syncService, convId, sessionId, "stopped");
      // A host that died mid-turn holds its claim; the pass continues it.
      if (turnClaims().get(sessionId)) void requestTurnClaimRecovery();
    },
    tooOld: (convId, sessionId, version, minimum) => {
      const message = `Claude Code ${version ?? "(unknown)"} is older than ${minimum}, which the SDK backend needs. Update Claude Code (claude update); the next message runs this session in tmux.`;
      syncService.setSessionError(convId, message).catch(logConvexFailure);
      sendAgentStatus(syncService, convId, sessionId, "stopped");
    },
  });
  // A start checks the claude binary's version before it launches (sdkBackendRefusal); read it now, off any start.
  void sdkBackendRefusal(launchBinary("claude", { warn: log })).catch(() => {});
  const sdkReattached = claudeSdkBackend
    .reattachAll()
    .then((convs) => {
      for (const conv of convs) {
        const sid = claudeSdkBackend?.sessionFor(conv);
        if (!sid) continue;
        conversationCache[sid] = conv;
        ensureManagedSessionHeartbeat(sid);
      }
      if (convs.length) log(`[claude-sdk] reattached ${convs.length} host(s)`);
    })
    .catch((err) =>
      log(
        `[claude-sdk] reattach failed: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );

  setHookStatusSink((sessionId, data) => {
    // One gate for every effect below. handleStatusData applies the same launch
    // fence internally, but it used to be the ONLY thing that saw a rejection:
    // a dropped post still wrote a durable status record and still scheduled a
    // transcript ingestion. Re-admitting here is a ledger lookup, and a drop
    // returns before handleStatusData, so the verdict is still logged once.
    if (!admitHookPost(sessionId, data)) return;

    const deferred = handleStatusData(sessionId, data);
    if (!deferred) persistHookStatus(sessionId, data);

    // Piggyback message sync onto hook events — fs.watch can miss events on macOS,
    // so use the reliable hook path to also trigger a transcript re-read.
    const transcriptPath = hookTranscriptFor(sessionId, data);
    if (transcriptPath) {
      const existingSync =
        ingestLifecycle.service?.findClaudeSync(transcriptPath);
      if (existingSync) {
        existingSync.invalidate();
      } else {
        const parts = transcriptPath.split(path.sep);
        const projectDirName = parts[parts.length - 2];
        const projectPath = resolveTranscriptProjectPath(
          transcriptPath,
          projectDirName,
        );

        if (
          !transcriptScopeRefusal(
            projectPath,
            config,
            launchedTranscript(sessionId, transcriptPath),
          )
        )
          ingestLifecycle.service
            ?.scheduleClaudeTranscript(transcriptPath, sessionId, projectPath)
            .invalidate();
      }
    }
  });

  // Clean up stale agent-status files every 30 minutes
  const statusCleanupInterval = setInterval(
    () => {
      (async () => {
        // The spool's own retention: a 7 day TTL and the 5 MB cap. The cap is
        // enforced here because the hook has no builtin that reads a file size
        // and must not spawn a process per event (ct-49531).
        await sweepStatusSpools(AGENT_STATUS_DIR).catch(() => {});
        const now = Date.now();
        const ttlMs = 60 * 60 * 1000;
        for (const f of await readAgentStatusFiles()) {
          // An unfinished turn's file is the watchdog's to settle (midWorkRevive.ts).
          if (!statusFileExpired(f.data?.status, f.mtimeMs, now, ttlMs))
            continue;
          await fs.promises.unlink(f.filePath).catch(() => {});
          lastHookStatus.delete(f.sessionId);
          awaitingAskUserQuestion.delete(f.sessionId);
          preAskUserQuestionStatus.delete(f.sessionId);
          lastAgentStatusSentAt.delete(f.sessionId);
          keystrokeInference.cancel(f.sessionId);
          openPermissionDialogs.delete(f.sessionId);
        }
        await sweepStatusLineStamps(now - ttlMs);
      })().catch(() => {});
    },
    30 * 60 * 1000,
  );
  boot.statusCleanupInterval = statusCleanupInterval;

  const CLAUDE_PLANS_DIR = path.join(
    process.env.HOME || "",
    ".claude",
    "plans",
  );
  const planFileSynced = new Map<string, number>();

  // The newest transcript directly under a project dir; a plan file names no
  // session, so the one written most recently is its owner.
  async function findMostRecentSessionId(): Promise<string | null> {
    const claudeProjectsDir = path.join(
      process.env.HOME || "",
      ".claude",
      "projects",
    );
    const files = await listFilesByMtime(claudeProjectsDir, {
      policy: { files: "plan" },
      maxDepth: 2,
      fileFilter: (rel) =>
        rel.includes(path.sep) &&
        rel.endsWith(".jsonl") &&
        !rel.includes("sessions-index"),
    });
    return files[0] ? path.basename(files[0].path, ".jsonl") : null;
  }

  async function handlePlanFile(filePath: string): Promise<void> {
    if (!filePath.endsWith(".md")) return;
    try {
      const stat = await fs.promises.stat(filePath);
      const lastSynced = planFileSynced.get(filePath);
      if (lastSynced && stat.mtimeMs <= lastSynced) return;
      // Stamped before the awaits: chokidar fires add and change for one
      // write 300ms apart, and both would pass the mtime gate and sync the
      // same content twice. A failed read gives the stamp back.
      planFileSynced.set(filePath, stat.mtimeMs);

      let content: string;
      try {
        content = await fs.promises.readFile(filePath, "utf-8");
      } catch (err) {
        if (planFileSynced.get(filePath) === stat.mtimeMs)
          planFileSynced.delete(filePath);
        throw err;
      }
      if (!content.trim()) return;

      const sessionId = await findMostRecentSessionId();
      if (!sessionId) return;

      syncService
        .syncPlanFromPlanMode({
          sessionId,
          planContent: content,
        })
        .then((planShortId) => {
          if (planShortId) {
            planModePlanMap.set(sessionId, planShortId);
            savePlanModeCache();
            log(
              `Synced plan file ${path.basename(filePath)} -> ${planShortId} for session ${sessionId.slice(0, 8)}`,
            );
          }
        })
        .catch((err) => {
          log(
            `Failed to sync plan file ${path.basename(filePath)}: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    } catch {}
  }

  if (fs.existsSync(CLAUDE_PLANS_DIR)) {
    const planFileWatcher = new RecursiveWatcher({
      path: CLAUDE_PLANS_DIR,
      filter: () => true,
      maxDepth: 1,
      debounceMs: 300,
      callback: (p, eventType) => {
        if (eventType !== "unlink") void handlePlanFile(p);
      },
    });
    planFileWatcher.on("error", () => {});
    planFileWatcher.start();
    log(`Plan file watcher started on ${CLAUDE_PLANS_DIR}`);
  }

  // Sweep ~/.claude/projects for files whose synced position trails their size and
  // push the missing bytes directly via processSessionFile — independent of the file
  // watcher. Runs at startup (files missed while the daemon was down), on wake (the
  // watcher's FSEvents stream may have gone silent across a sleep), and after
  // reconciliation rewinds positions (so its repair actually ships, not just resets).
  const runUnsyncedSweepOnce = async (
    reason: string,
    opts: { maxAgeMs?: number; concurrency?: number; paceMs?: number } = {},
  ) => {
    // Every Claude config dir's projects tree (claudeConfigDirs.ts).
    const claudeProjectsRoots = claudeProjectsDirs().filter((dir) =>
      fs.existsSync(dir),
    );
    if (claudeProjectsRoots.length === 0) {
      log(`${reason}: No projects directory found, skipping`);
      return;
    }

    let unsyncedFiles: string[] = [];
    try {
      for (const root of claudeProjectsRoots) {
        unsyncedFiles.push(
          ...(await findUnsyncedFilesAsync(
            root,
            opts.maxAgeMs,
            (filePath, observation) =>
              isTranscriptFileInSyncScope(filePath, config, observation?.cwd),
            watchDirFilter,
            { dirs: "claudeWatch", files: "jsonl" },
          )),
        );
      }
    } catch (err) {
      logError(
        `${reason} failed to find unsynced files`,
        err instanceof Error ? err : new Error(String(err)),
      );
      return;
    }

    if (unsyncedFiles.length > 0) {
      log(`${reason}: Found ${unsyncedFiles.length} files needing sync`);

      await runBounded(
        unsyncedFiles,
        opts.concurrency ?? bootPacingNow().startupSyncConcurrency,
        async (filePath) => {
          // Yield between files: processSessionFile's read+parse is synchronous CPU
          // work, and a backlog sweep runs dozens of files. Without this the sweep
          // monopolizes the loop for minutes and heartbeats/deliveries starve.
          // A paced sweep (the history import) also waits, so thousands of old
          // transcripts reach the backend as a trickle, not a burst.
          await new Promise((resolve) =>
            opts.paceMs
              ? setTimeout(resolve, opts.paceMs)
              : setImmediate(resolve),
          );
          const parts = filePath.split(path.sep);
          const sessionId = resolveSessionId(filePath);

          const isSubagentFile = parts.includes("subagents");
          let projectDirName: string;
          if (isSubagentFile) {
            const subagentsIdx = parts.lastIndexOf("subagents");
            projectDirName = parts[subagentsIdx - 2] || parts[parts.length - 2];
          } else {
            projectDirName = parts[parts.length - 2];
          }
          const projectPath = resolveTranscriptProjectPath(
            filePath,
            projectDirName,
          );
          if (
            transcriptScopeRefusal(
              projectPath,
              config,
              launchedTranscript(sessionId, filePath),
            )
          )
            return;

          let parentConversationId: string | undefined;
          if (isSubagentFile) {
            const subagentsIdx = parts.lastIndexOf("subagents");
            const parentSessionId = parts[subagentsIdx - 1];
            if (parentSessionId && conversationCache[parentSessionId]) {
              parentConversationId = conversationCache[parentSessionId];
            }
            try {
              const metaPath = filePath.replace(/\.jsonl$/, ".meta.json");
              if (fs.existsSync(metaPath)) {
                const meta = JSON.parse(fs.readFileSync(metaPath, "utf-8"));
                if (meta.description)
                  subagentDescriptions.set(sessionId, meta.description);
              }
            } catch {}
          }

          log(
            `${reason}: Syncing ${sessionId}${parentConversationId ? ` (subagent of ${parentConversationId})` : ""}`,
          );
          await retryOnIngestCapacity(() =>
            transcriptHandoffHost.syncClaudeTranscript(
              filePath,
              sessionId,
              projectPath,
              parentConversationId,
            ),
          );
        },
        reason,
      );

      // Resolve any remaining pending subagent parents after all files processed
      for (const [childSessionId, parentSessionId] of pendingSubagentParents) {
        const parentConvId = conversationCache[parentSessionId];
        const childConvId = conversationCache[childSessionId];
        if (parentConvId && childConvId) {
          syncService
            .linkSessions(
              parentConvId,
              childConvId,
              subagentDescriptions.get(childSessionId),
            )
            .then(() => {
              log(
                `${reason}: Linked subagent ${childSessionId.slice(0, 8)} -> parent ${parentSessionId.slice(0, 8)}`,
              );
            })
            .catch((err) => {
              log(
                `${reason}: Failed to link subagent ${childSessionId.slice(0, 8)}: ${err}`,
              );
            });
          pendingSubagentParents.delete(childSessionId);
        }
      }

      log(`${reason}: Completed syncing ${unsyncedFiles.length} files`);
    } else {
      log(`${reason}: All files up to date`);
    }
  };

  // Serialize sweeps: startup, wake recovery, and reconciliation can all fire one, and
  // two overlapping runs would race processSessionFile on the same file (each advances
  // the shared synced position). If one is active, mark that another pass is needed and
  // let the running sweep loop once more — so a wake during a slow startup scan isn't lost.
  let unsyncedSweepRunning = false;
  let unsyncedSweepQueued = false;
  const syncUnsyncedFiles = async (
    reason: string,
    opts?: Parameters<typeof runUnsyncedSweepOnce>[1],
  ): Promise<void> => {
    if (unsyncedSweepRunning) {
      unsyncedSweepQueued = true;
      return;
    }
    unsyncedSweepRunning = true;
    try {
      do {
        unsyncedSweepQueued = false;
        await runUnsyncedSweepOnce(reason, opts);
      } while (unsyncedSweepQueued);
    } finally {
      unsyncedSweepRunning = false;
    }
  };

  // The history import (decision sd-2537): a machine just linked to an account
  // uploads every transcript on disk, not only the last week's the sweep
  // covers. One file at a time with a pause between, so a machine with
  // thousands of transcripts trickles them in. The server keeps a session
  // that was already over a week old when it arrived out of the inbox
  // (conversations.history_import); search and history have it. The flag
  // clears only after a full pass, so an interrupted import resumes on the
  // next start and skips what already synced.
  const runHistoryImport = async (): Promise<void> => {
    if (!readConfig()?.history_import_pending) return;
    log("History import: uploading every transcript on disk");
    await syncUnsyncedFiles("History import", {
      maxAgeMs: HISTORY_IMPORT_MAX_AGE_MS,
      concurrency: 1,
      paceMs: HISTORY_IMPORT_PACE_MS,
    });
    patchConfig({ history_import_pending: undefined });
    log("History import: done");
  };

  // Expose the sweep to reconciliation (watcher-independent backstop) and define the
  // wake-recovery handler the event-loop monitor calls. Reentrancy is guarded so a
  // burst of wake ticks collapses to a single restart+sweep in flight, and a
  // completed recovery is not repeated within a floor interval — a second wake
  // minutes after the first has a freshly-restarted watcher and a just-swept
  // backlog, so re-running the full recovery only adds load at the worst time.
  pushUnsyncedFilesHandler = syncUnsyncedFiles;
  // `cast sync` asks for this sweep with SIGUSR2, so a manual sync runs the
  // daemon's own ingest (subagent parenting, redaction, the shared cache)
  // instead of a second uploader racing it.
  process.on("SIGUSR2", () => {
    void syncUnsyncedFiles("Manual sync").catch(() => {});
  });
  const WAKE_RECOVERY_MIN_INTERVAL_MS = 3 * 60 * 1000;
  let wakeRecoveryInProgress = false;
  let lastWakeRecoveryDoneAt = 0;
  wakeRecoveryHandler = () => {
    if (wakeRecoveryInProgress) return;
    if (Date.now() - lastWakeRecoveryDoneAt < WAKE_RECOVERY_MIN_INTERVAL_MS) {
      log(
        "Wake recovery: skipped (previous recovery completed under 3 minutes ago)",
      );
      return;
    }
    wakeRecoveryInProgress = true;
    void runWakeRecovery({
      restartWatcher: () => watcher.restart(),
      sweep: () => syncUnsyncedFiles("Wake recovery"),
      onWatcherRestarted: () => {
        lastWatcherEventTime = Date.now();
      },
      log: (msg) => log(msg),
      logError: (msg, err) => logError(msg, err),
    }).finally(() => {
      wakeRecoveryInProgress = false;
      lastWakeRecoveryDoneAt = Date.now();
    });
  };

  // Run startup scan in background (don't block daemon startup)
  void afterWorkerActivation(() =>
    syncUnsyncedFiles("Startup scan")
      .then(runHistoryImport)
      .then(async () => {
        // Backfill: detect unlinked plan handoff children.
        //
        // Iterates FILES (one readdir per project dir), not cache entries: the old
        // shape re-listed the projects dir and existsSync-probed every dir for each
        // of ~14k cached sessions, then head-read nearly every transcript — hundreds
        // of thousands of synchronous FS calls that pinned the event loop ~8s per
        // boot (and 30s+ under load), which is what starved message delivery on
        // 2026-08-15. A handoff prompt is the child's FIRST user message, so only
        // recently-modified transcripts can still need linking — old ones were
        // linked when first seen or never will be. All FS via fs.promises, with a
        // yield per directory, so the loop stays responsive throughout.
        const claudeProjectsDir = path.join(
          process.env.HOME || "",
          ".claude",
          "projects",
        );
        const HANDOFF_BACKFILL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
        const cutoffMs = Date.now() - HANDOFF_BACKFILL_WINDOW_MS;
        let linked = 0;
        const alreadyLinked = new Set(planHandoffChildren.values());
        const examined = new Set<string>();
        let projDirs: string[] = [];
        try {
          projDirs = await fs.promises.readdir(claudeProjectsDir);
        } catch {}
        for (const dir of projDirs) {
          let entries: string[] = [];
          try {
            entries = await fs.promises.readdir(
              path.join(claudeProjectsDir, dir),
            );
          } catch {
            continue;
          }
          for (const entry of entries) {
            if (!entry.endsWith(".jsonl")) continue;
            const childSessionId = entry.slice(0, -".jsonl".length);
            if (examined.has(childSessionId)) continue;
            const childConvId = conversationCache[childSessionId];
            if (!childConvId || alreadyLinked.has(childConvId)) continue;
            const fp = path.join(claudeProjectsDir, dir, entry);
            try {
              const st = await fs.promises.stat(fp);
              if (st.mtimeMs < cutoffMs) continue;
            } catch {
              continue;
            }
            examined.add(childSessionId);
            try {
              const headContent = readFileHeadLines(fp, 16, 1024 * 1024);
              const msgs = parseSessionFile(headContent);
              const userMsgs = msgs
                .filter((m) => m.role === "user")
                .slice(0, 3);
              for (const msg of userMsgs) {
                if (!msg.content) continue;
                const parentSessionId = handoffParentSessionId(
                  msg.content,
                  childSessionId,
                );
                if (parentSessionId !== null) {
                  if (parentSessionId) {
                    const parentConvId = conversationCache[parentSessionId];
                    if (
                      parentConvId &&
                      linkPlanHandoffChild(
                        planHandoffChildren,
                        parentConvId,
                        childConvId,
                      )
                    ) {
                      try {
                        await syncService.linkPlanHandoff(
                          parentConvId,
                          childConvId,
                        );
                        linked++;
                        log(
                          `Backfill: linked plan handoff ${childSessionId.slice(0, 8)} -> parent ${parentSessionId.slice(0, 8)}`,
                        );
                      } catch (err) {
                        log(
                          `Backfill: failed to link ${childSessionId.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`,
                        );
                      }
                    }
                  }
                  break;
                }
              }
            } catch {}
          }
          // One yield per directory keeps the backfill from monopolizing the loop.
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        if (linked > 0)
          log(`Backfill: linked ${linked} plan handoff session(s)`);
      })
      .catch((err) => {
        logError(
          "Startup scan failed",
          err instanceof Error ? err : new Error(String(err)),
        );
      }),
  );

  turnClaimRecovery = makeTurnClaimRecovery(syncService);
  // The first pass waits for what the previous daemon left on disk: the
  // statuses hooks spooled while it was down open or release claims, and a
  // reattached SDK host says itself that it is alive.
  void Promise.allSettled([statusReplayed, sdkReattached]).then(() => {
    setTimeout(() => {
      turnClaimBootDone = true;
      void requestTurnClaimRecovery();
    }, 15_000).unref?.();
  });
  const watchdogInterval = startWatchdog({
    ...transcriptDeps,
    watcher,
    handoff: transcriptHandoffHost,
    syncStaleCursorTranscript: (filePath) =>
      ingestLifecycle.service?.syncStaleCursorTranscript(filePath) ??
      Promise.resolve(),
  });
  boot.watchdogInterval = watchdogInterval;

  const versionCheckInterval = startVersionChecker(syncService);
  boot.versionCheckInterval = versionCheckInterval;
  const reconciliationInterval = startReconciliation(
    syncService,
    retryQueue,
    conversationCache,
    config,
  );
  boot.reconciliationInterval = reconciliationInterval;
  startWorktreePools();

  const cursorWatcher = new CursorWatcher();
  boot.cursorWatcher = cursorWatcher;

  cursorWatcher.on("ready", () => {
    log("Cursor watcher ready");
  });

  cursorWatcher.on("session", (event: CursorSessionEvent) =>
    ingestLifecycle.service?.handleCursorDatabaseEvent(event),
  );

  cursorWatcher.on("error", (error: Error) => {
    logError("Cursor watcher error", error);
  });

  cursorWatcher.on("denied", () => {
    saveDaemonState({ cursorAccess: "denied" });
    log(
      "Cursor sync stopped: macOS denied access to Cursor's data — run `cast doctor` for fix steps",
    );
  });

  const cursorDecision = cursorWatcherDecision({
    platform: process.platform,
    pref: config.cursor_sync,
    recordedAccess: readDaemonState().cursorAccess,
  });
  if (cursorDecision === "start") {
    void (async () => {
      const probe =
        process.platform === "darwin" ? await probeCursorAccess() : "ok";
      if (probe === "denied") {
        saveDaemonState({ cursorAccess: "denied" });
        log(
          "Cursor sync unavailable: macOS denied access to Cursor's data — run `cast doctor` for fix steps",
        );
      } else {
        if (process.platform === "darwin" && probe === "ok") {
          saveDaemonState({ cursorAccess: "granted" });
        }
        void afterWorkerActivation(() => cursorWatcher.start());
      }
    })();
  } else if (
    cursorDecision === "needs-consent" &&
    fs.existsSync(defaultCursorPath())
  ) {
    log(
      "Cursor detected but not synced — run `cast cursor on` to enable (macOS will ask to allow access once)",
    );
  }

  const cursorTranscriptWatcher = new CursorTranscriptWatcher();
  boot.cursorTranscriptWatcher = cursorTranscriptWatcher;

  cursorTranscriptWatcher.on("ready", () => {
    log("Cursor transcript watcher ready");
  });

  cursorTranscriptWatcher.on("session", (event: CursorTranscriptEvent) => {
    void ingestLifecycle.service?.handleCursorTranscriptEvent(event);
  });

  cursorTranscriptWatcher.on("error", (error: Error) => {
    logError("Cursor transcript watcher error", error);
  });

  if (config.cursor_sync !== "off") {
    void afterWorkerActivation(() => cursorTranscriptWatcher.start());
  }

  const pendingCloudGit = new Map<string, CloudAgentGit>();
  const applyCloudGit = (agentId: string) => {
    const git = pendingCloudGit.get(agentId);
    const conversationId = conversationCache[agentId];
    if (!git || !conversationId) return;
    pendingCloudGit.delete(agentId);
    void syncService
      .updateGitState({
        conversation_id: conversationId,
        ...(git.branch ? { git_branch: git.branch } : {}),
        ...(git.repoUrl ? { git_remote_url: git.repoUrl } : {}),
        clear: [
          ...CLOUD_MIRROR_LOCAL_GIT_FIELDS,
          ...(git.branch ? [] : ["git_branch" as const]),
        ],
      })
      .catch(() => undefined)
      .then((saved) => {
        if (saved?.updated)
          log(
            `[cloud-git] ${agentId} -> ${conversationId.slice(0, 12)}: ${git.branch ? `branch ${git.branch}` : "no branch"}${git.prUrl ? ` (${git.prUrl})` : ""}`,
          );
        if (saved || pendingCloudGit.has(agentId)) return;
        pendingCloudGit.set(agentId, git);
        log(
          `[cloud-git] ${agentId}: git state not saved, held for its next mirror event`,
        );
      });
  };
  void afterWorkerActivation(() =>
    cloudAgents.startWatchers({
      syncSetting: (field) => {
        const value = (activeConfig as Record<string, unknown> | null)?.[field];
        return typeof value === "boolean" ? value : undefined;
      },
      resolveRepoDir: resolveLocalRepoFor,
      log,
      onTranscript: (spec, event) => {
        const client =
          spec.agentType !== "claude" &&
          (INGEST_CLIENTS as readonly string[]).includes(spec.agentType)
            ? (spec.agentType as CloudMirrorSource["mirror"])
            : null;
        if (!client) {
          log(
            `${cloudAgentLogTag({ spec })} no ingest for agent type ${spec.agentType}: its mirror is written but never synced`,
          );
          return;
        }
        void ingestLifecycle.service
          ?.handleTranscriptFileEvent(
            event,
            spec.label,
            client,
            async () =>
              (await readMetaJson(path.dirname(event.filePath)))?.cwd ?? null,
            async () => {
              await processTranscriptDeltaSession(
                { mirror: client },
                event.filePath,
                event.sessionId,
                syncService,
                config.user_id!,
                config.team_id,
                conversationCache,
                retryQueue,
                pendingMessages,
                updateState,
              );
              applyCloudGit(event.sessionId);
            },
          )
          .catch((error) =>
            logError(
              `${spec.label} mirror event failed (${event.filePath})`,
              error,
            ),
          );
      },
      onGit: (git) => {
        pendingCloudGit.set(git.agentId, git);
        applyCloudGit(git.agentId);
      },
    }),
  );

  const { sharedCodexApproval } =
    await import("./execution/shared-codex-approval.js");
  if (bootStop.stopped()) return;
  const appServerApproval = await sharedCodexApproval(syncService, (thread) =>
    appServerThreads.get(thread),
  );
  if (bootStop.stopped(appServerApproval.close)) return;
  codexApprovalHookShutdown = appServerApproval.close;
  codexAppServerInstance = new CodexAppServer({
    log,
    defaultPermissions: () => resolveCodexPermissionDefaults(activeConfig),
    approval: appServerApproval.policy,
  });

  codexRecoveryQueue = new CodexRecoveryQueue(
    rehydratePersistedAppServerThreads,
    () => appServerRecoveryRetryAt.clear(),
    (err) =>
      log(
        `[codex-app-server] rehydrate failed: ${err instanceof Error ? err.message : String(err)}`,
      ),
  );
  codexAppServerInstance.on("ready", () => codexRecoveryQueue?.request(true));
  const appServerRecoveryTimer = setInterval(
    () => codexRecoveryQueue?.request(),
    30_000,
  );
  boot.appServerRecoveryTimer = appServerRecoveryTimer;
  appServerRecoveryTimer.unref();

  codexAppServerInstance.on("exited", () => {
    void appServerApproval.endAll();
    if (appServerThreads.size > 0 || appServerConversations.size > 0) {
      log(
        `[codex-app-server] clearing ${appServerThreads.size} live thread registration(s) after exit`,
      );
      // Notify every active conversation that its session has stopped
      // before wiping the maps, so the UI doesn't stay stuck on "working"
      for (const [threadId, entry] of appServerThreads) {
        sendAgentStatus(syncService, entry.conversationId, threadId, "stopped");
        stopManagedSessionHeartbeat(threadId);
      }
    }
    clearLiveAppServerThreadRegistrations();
  });

  codexAppServerInstance.on(
    "turnCompleted",
    async (
      threadId: string,
      turnId: string,
      messages: any[],
      status: string,
      turnError?: { message?: string } | null,
    ) => {
      const entry = appServerThreads.get(threadId);
      try {
        if (!entry) return;
        const record = persistedAppServerThreads.get(entry.conversationId);
        if (record && !(appServerShuttingDown && status === "interrupted")) {
          persistedAppServerThreads.set(
            entry.conversationId,
            settledCodexRecord(record, turnId),
          );
          persistAppServerThreadRegistrations();
        }
        if (status === "failed") {
          const message =
            turnError?.message || "Codex turn failed without an error message";
          if (
            message.includes(
              "Your access token could not be refreshed because you have since logged out or signed in to another account",
            )
          ) {
            codexAppServerInstance?.noteAuthRefreshFailure();
          }
          logError(
            `[codex-app-server] turn ${turnId.slice(0, 8)} failed`,
            new Error(message),
            threadId,
          );
          await syncService.setSessionError(entry.conversationId, message, {
            force: true,
          });
        }
        sendAgentStatus(
          syncService,
          entry.conversationId,
          threadId,
          status === "completed"
            ? resolveTurnEndStatus(threadId, null)
            : "stopped",
        );
        await syncAppServerTurnMessagesIfChanged(
          turnId,
          entry.conversationId,
          messages as RawMessage[],
          syncService,
          retryQueue,
          threadId.slice(0, 8),
        );
        if (status === "completed") {
          markAppServerConversationResumable(entry.conversationId, threadId);
        }
      } catch (err) {
        logError(
          `[codex-app-server] could not sync completed turn ${turnId.slice(0, 8)}`,
          err instanceof Error ? err : new Error(String(err)),
          threadId,
        );
      } finally {
        clearAppServerTurnProgress(turnId);
      }
    },
  );

  // turn/started fires before the turn/start response resolves, so the record
  // written there cannot yet know an override was accepted. This closes the gap:
  // once the server confirms a policy, persist it.
  // Policy persistence, including the invalidation barrier: a clear that cannot
  // be written refuses the request rather than letting a narrowing fly against a
  // record that still grants the old access.
  registerPolicyPersistenceHandlers({
    client: codexAppServerInstance,
    conversationForThread: (threadId) =>
      appServerThreads.get(threadId)?.conversationId,
    persist: persistThreadPolicyOnly,
  });

  codexAppServerInstance.on(
    "turnStarted",
    (threadId: string, turnId: string, model?: string) => {
      const entry = appServerThreads.get(threadId);
      if (!appServerTurnProgress.has(turnId))
        appServerTurnProgress.set(
          turnId,
          makeAppServerTurnProgress(threadId, model),
        );
      if (entry) {
        const previous = persistedAppServerThreads.get(entry.conversationId);
        persistedAppServerThreads.set(
          entry.conversationId,
          persistedCodexTurnStart({
            entry,
            previous,
            turnId,
            sandboxPolicy: policyForPersist(threadId, previous),
            recovering: appServerRecoveringThreads.has(threadId),
          }),
        );
        persistAppServerThreadRegistrations();
        appServerRecoveryRetryAt.delete(entry.conversationId);
        markTurnStarted(threadId, Date.now());
        sendAgentStatus(syncService, entry.conversationId, threadId, "working");
        // Persist early so mid-turn threads survive an app-server crash
        markAppServerConversationResumable(entry.conversationId, threadId);
      }
    },
  );

  registerAppServerSpawnTracking(
    codexAppServerInstance,
    (threadId) => appServerThreads.get(threadId)?.conversationId,
    (messages, parent) =>
      trackTmuxSpawns(messages, parent, syncService, conversationCache),
    (err) =>
      logError(
        "[codex-app-server] could not track spawned session",
        err instanceof Error ? err : new Error(String(err)),
      ),
  );

  codexAppServerInstance.on(
    "itemCompleted",
    (threadId: string, turnId: string, item: ThreadItem) => {
      const entry = appServerThreads.get(threadId);
      const progress = appServerTurnProgress.get(turnId);
      if (!entry || !progress) return;
      const record = persistedAppServerThreads.get(entry.conversationId);
      if (record?.activeTurnId === turnId && record.recoveryAttempts) {
        persistedAppServerThreads.set(entry.conversationId, {
          ...record,
          recoveryAttempts: 0,
        });
        persistAppServerThreadRegistrations();
      }
      const index = progress.items.findIndex((entry) => entry.id === item.id);
      progress.items[index < 0 ? progress.items.length : index] = item;
      const messages = threadItemsToMessages(progress.items) as RawMessage[];
      syncAppServerTurnMessagesIfChanged(
        turnId,
        entry.conversationId,
        messages,
        syncService,
        retryQueue,
        threadId.slice(0, 8),
      ).catch((err) => {
        log(
          `[codex-app-server] live sync failed for thread ${threadId.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    },
  );

  codexAppServerInstance.on(
    "statusChanged",
    (threadId: string, status: AppServerThreadStatus) => {
      const entry = appServerThreads.get(threadId);
      if (!entry) return;
      const agentStatus = mapCodexAppServerThreadStatusToAgentStatus(status);
      if (!agentStatus) return;
      const activeFlags = status.activeFlags?.length
        ? ` flags=${status.activeFlags.join(",")}`
        : "";
      log(
        `[codex-app-server] thread ${threadId.slice(0, 8)} status=${status.type}${activeFlags} -> ${agentStatus}`,
      );
      sendAgentStatus(syncService, entry.conversationId, threadId, agentStatus);
    },
  );

  codexAppServerInstance.on(
    "threadNameUpdated",
    async (threadId: string, name: string | null) => {
      if (!name) return;
      const entry = appServerThreads.get(threadId);
      if (!entry) return;
      try {
        await syncService.updateTitle(entry.conversationId, name);
        log(
          `[codex-app-server] updated title for thread ${threadId.slice(0, 8)}: ${name}`,
        );
      } catch {}
    },
  );

  codexAppServerInstance.on("error", (err: Error) => {
    log(`[codex-app-server] error: ${err.message}`);
  });

  codexAppServerInstance.on("binaryNotFound", (binary: string) => {
    log(
      `[codex-app-server] "${binary}" not installed -- codex sessions will return install instructions`,
    );
  });

  if (bootStop.stopped()) return;
  try {
    codexAppServerInstance.start();
    log("[codex-app-server] started");
  } catch (err: any) {
    log(
      `[codex-app-server] failed to start: ${err?.message ?? err} -- codex features disabled`,
    );
  }
  const startedFenced = await startFencedExecutionRuntime({
    transport: syncService,
    startGate: fencedStartGate,
    accountLifecycleGate,
    ownerDeviceId: deviceId(),
    configDir: CONFIG_DIR,
    siteUrl: resolveSiteUrl({ ...config, convex_url: convexUrl }),
    bearer: config.auth_token,
    codexCommand: () => [launchBinary("codex"), "app-server"],
    codexPermissions: () => resolveCodexPermissionDefaults(activeConfig),
    codexInstructions: buildCodexStableContext.bind(null, activeConfig),
    claude: {
      binary: () => launchBinary("claude", { warn: log }),
      spawnPrefix: disclaimArgv,
      launchArgs: () =>
        sanitizeBinaryArgs(terminalLaunchArgs("claude", activeConfig)),
      bindTranscript: bindSessionToConversation,
    },
    display: {
      syncService,
      retryQueue,
      conversationCache,
      mapCodexAppServerThreadStatusToAgentStatus,
      sendAgentStatus,
      trackTmuxSpawns,
      syncMessagesBatch: syncLiveMessages,
    },
    codexAppServer: codexAppServerInstance
      ? {
          client: codexAppServerInstance,
          defaultPermissions: () =>
            resolveCodexPermissionDefaults(activeConfig),
          threads: appServerThreads,
          isRunning: () => Boolean(codexAppServerInstance?.running),
          registerThread: ({ conversationId, threadId, ...p }) =>
            registerAppServerConversation(conversationId, threadId, {
              ...p,
              persist: true,
            }),
          teardownConversation: (id) =>
            teardownConversationBackendsLive(id, { interruptActiveTurn: true }),
        }
      : undefined,
    resolveImage: (storageId) => downloadImage(storageId, syncService),
    resolveFile: (ref) =>
      downloadAttachedFile(ref, (id) => syncService.getImageUrl(id), log),
    log,
  });
  if (bootStop.stopped(() => startedFenced.fencedRuntime.stop())) return;
  codexOwnedPilot = startedFenced.ownedPilot;
  const fencedRuntime = startedFenced.fencedRuntime;
  boot.fencedRuntime = fencedRuntime;
  const dirEventWatchers: DirEventWatcher[] = [];
  boot.dirEventWatchers = dirEventWatchers;
  const registerJsonlDirWatcher = (
    dirWatcher: DirEventWatcher,
    label: string,
    pass: (event: TranscriptDirEvent) => Promise<unknown>,
  ): void =>
    ingestLifecycle.service?.registerDirWatcher(
      dirWatcher,
      label,
      pass,
      dirEventWatchers,
    );

  registerJsonlDirWatcher(
    new TranscriptDirWatcher(transcriptDirWatcherConfig("codex")),
    "Codex",
    (event) =>
      processCodexSession(
        event.filePath,
        event.sessionId,
        syncService,
        config.user_id!,
        config.team_id,
        conversationCache,
        retryQueue,
        pendingMessages,
        titleCache,
        updateState,
      ),
  );

  registerJsonlDirWatcher(
    new TranscriptDirWatcher(transcriptDirWatcherConfig("gemini")),
    "Gemini",
    (event) =>
      processGeminiSession(
        event.filePath,
        event.sessionId,
        event.projectHash ?? "",
        syncService,
        config.user_id!,
        config.team_id,
        conversationCache,
        retryQueue,
        pendingMessages,
        titleCache,
        updateState,
      ),
  );

  // OpenCode's SQLite-store watcher rides the same registration seam: it emits
  // per-session `session` events (filePath = the session id, which the seam uses
  // only as an opaque per-session debounce key), and processOpencodeSession
  // assembles+syncs the whole session from the DB each pass.
  registerJsonlDirWatcher(new OpencodeStorageWatcher(), "OpenCode", (event) =>
    processOpencodeSession(
      event.sessionId,
      syncService,
      config.user_id!,
      config.team_id,
      conversationCache,
      retryQueue,
      pendingMessages,
      titleCache,
      updateState,
    ),
  );

  registerJsonlDirWatcher(
    new TranscriptDirWatcher(transcriptDirWatcherConfig("pi")),
    "pi",
    (event) =>
      processPiSession(
        event.filePath,
        event.sessionId,
        syncService,
        config.user_id!,
        config.team_id,
        conversationCache,
        retryQueue,
        pendingMessages,
        updateState,
      ),
  );

  registerJsonlDirWatcher(
    new TranscriptDirWatcher(transcriptDirWatcherConfig("grok")),
    "grok",
    (event) =>
      processGrokSession(
        event.filePath,
        event.sessionId,
        syncService,
        config.user_id!,
        config.team_id,
        conversationCache,
        retryQueue,
        pendingMessages,
        updateState,
      ),
  );

  registerJsonlDirWatcher(
    new TranscriptDirWatcher(transcriptDirWatcherConfig("muse")),
    "muse",
    (event) =>
      processMuseSession(
        event.filePath,
        event.sessionId,
        syncService,
        config.user_id!,
        config.team_id,
        conversationCache,
        retryQueue,
        pendingMessages,
        updateState,
      ),
  );

  registerJsonlDirWatcher(
    new TranscriptDirWatcher(transcriptDirWatcherConfig("antigravity")),
    "antigravity",
    (event) =>
      processAntigravitySession(
        event.filePath,
        event.sessionId,
        syncService,
        config.user_id!,
        config.team_id,
        conversationCache,
        retryQueue,
        pendingMessages,
        updateState,
      ),
  );

  const subscriptionClient = syncService.getSubscriptionClient();

  // A subscribed query that errors SERVER-SIDE (e.g. "timed out performing too
  // many system operations" during a backend brownout) becomes a zombie: the
  // client keeps the listener registered, but convex only re-executes an errored
  // query when its recorded read set changes — and a failed execution may leave
  // none. Without an onError handler the error surfaced as a single unhandled
  // rejection and the delivery rail stayed silent until the next daemon restart
  // (2026-08-30: eight hours of stranded pending sends). Tearing down and
  // resubscribing issues a fresh AddQuery, which forces a fresh server execution.
  const makeSubscriptionErrorHandler = (
    name: string,
    teardown: () => void,
    resubscribe: () => void,
  ) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    return (err: unknown) => {
      if (timer) return;
      try {
        teardown();
      } catch {}
      const delay = getReconnectDelay();
      const msg = err instanceof Error ? err.message : String(err);
      logDelivery(
        `${name} subscription errored (${msg.slice(0, 200)}); resubscribing in ${Math.round(delay / 1000)}s`,
      );
      timer = setTimeout(() => {
        timer = null;
        resubscribe();
      }, delay);
    };
  };

  // On-demand repository reads: a page asked for a file, a deeper tree, an
  // older history page, a blame, a compare or a commit's diff in a repository
  // no GitHub App covers, and this machine publishes a checkout of it (see
  // publishLocalRepos). The server hands the request here; the answer is the
  // cache row GitHub would have produced, or the reason there is none. Each
  // request is answered once per daemon; several machines may race, and the
  // server keeps the first answer. Engine in repoMirror.ts.
  const localReadsInFlight = new Set<string>();
  const handleLocalReads = async (requests: unknown) => {
    if (!Array.isArray(requests) || requests.length === 0) return;
    for (const request of requests as LocalReadRequest[]) {
      if (!request?._id || localReadsInFlight.has(request._id)) continue;
      localReadsInFlight.add(request._id);
      (async () => {
        if (
          !(await fs.promises.access(request.root).then(
            () => true,
            () => false,
          ))
        )
          return;
        const answer = await answerLocalRead(request);
        const result = await syncService.answerLocalRead({
          request_id: request._id,
          ...answer,
        });
        const what = `${request.repository} ${request.kind} ${request.ref}${request.path ? `:${request.path}` : ""}`;
        if ("error" in answer)
          log(`[REPOMIRROR] could not answer ${what}: ${answer.error}`);
        else if (result?.ok) log(`[REPOMIRROR] answered ${what}`);
        else if (result?.reason !== "gone")
          log(
            `[REPOMIRROR] answer for ${what} not accepted${result?.reason ? ` (${result.reason})` : ""}`,
          );
      })()
        .catch((e) =>
          log(
            `[REPOMIRROR] ${request.kind} ${request.ref} failed: ${(e as Error)?.message ?? e}`,
          ),
        )
        .finally(() => localReadsInFlight.delete(request._id));
    }
  };
  let localReadsUnsubscribe: (() => void) | null = null;
  const setupLocalReadSubscription = () => {
    try {
      localReadsUnsubscribe = subscriptionClient.onUpdate(
        "repos:pendingLocalReads" as any,
        { api_token: config.auth_token },
        (requests: unknown) => {
          void handleLocalReads(requests);
        },
        makeSubscriptionErrorHandler(
          "Local repository reads",
          () => {
            if (localReadsUnsubscribe) {
              localReadsUnsubscribe();
              localReadsUnsubscribe = null;
            }
          },
          () => setupLocalReadSubscription(),
        ),
      );
    } catch (err) {
      const delay = getReconnectDelay();
      logWarn(
        `Local repository reads subscription lost, reconnecting in ${delay}ms`,
      );
      setTimeout(() => setupLocalReadSubscription(), delay);
    }
  };
  setupLocalReadSubscription();

  // A mod's UI waits on its local half ($.local.call): claim each call as it
  // lands rather than on the runner's fallback poll.
  let modCallsUnsubscribe: (() => void) | null = null;
  const setupModCallSubscription = () => {
    try {
      modCallsUnsubscribe = subscriptionClient.onUpdate(
        "modLocal:cliPendingCall" as any,
        { api_token: config.auth_token },
        (pending: unknown) => {
          if (pending) localMods?.wakeCalls();
        },
        makeSubscriptionErrorHandler(
          "Mod calls",
          () => {
            if (modCallsUnsubscribe) {
              modCallsUnsubscribe();
              modCallsUnsubscribe = null;
            }
          },
          () => setupModCallSubscription(),
        ),
      );
    } catch {
      setTimeout(() => setupModCallSubscription(), getReconnectDelay());
    }
  };
  setupModCallSubscription();

  const setupCommandSubscription = () => {
    try {
      log("Setting up daemon commands subscription");
      commandUnsubscribe = subscriptionClient.onUpdate(
        "users:getMyPendingCommands" as any,
        {
          api_token: config.auth_token,
          device_id: deviceId(),
          boot_id: BOOT_ID,
        },
        async (commands: any) => {
          if (!commands || !Array.isArray(commands) || commands.length === 0) {
            return;
          }

          log(
            `Command subscription update: ${commands.length} pending command(s)`,
          );

          await executeCommandBatch(commands, config, "SUBSCRIPTION");

          resetReconnectDelay();
        },
        makeSubscriptionErrorHandler(
          "Command",
          () => {
            if (commandUnsubscribe) {
              commandUnsubscribe();
              commandUnsubscribe = null;
            }
          },
          () => setupCommandSubscription(),
        ),
      );
      log("Command subscription established successfully");
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      logError("Command subscription error", error);
      if (commandUnsubscribe) {
        commandUnsubscribe();
        commandUnsubscribe = null;
      }

      const delay = getReconnectDelay();
      logWarn(`Command subscription lost, reconnecting in ${delay}ms`);
      setTimeout(() => {
        setupCommandSubscription();
      }, delay);
    }
  };

  if (bootStop.stopped()) return;
  setupCommandSubscription();
  heartbeatSupervisor.armWatchdog();

  process.on("SIGTERM", () => {
    shutdown().catch((err) => {
      log(
        `Shutdown error: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exit(1);
    });
  });

  process.on("SIGINT", () => {
    shutdown().catch((err) => {
      log(
        `Shutdown error: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exit(1);
    });
  });

  await new Promise(() => {});
}

// Flag to prevent double execution when imported and called via runDaemon
let daemonStarted = false;

export async function runDaemon(): Promise<void> {
  if (daemonStarted) return;
  daemonStarted = true;
  recordRemoteLaunch();
  return main();
}
export async function runWatchdog(): Promise<void> {
  const config = readConfig();
  if (!config?.auth_token || !config?.convex_url) {
    process.exit(0);
  }

  const siteUrl = resolveSiteUrl(config);
  const version = getVersion();
  // The watchdog's own lines go to its own file, never daemon.log: daemon.log's
  // mtime is the busy-grace evidence that the DAEMON ran JS, and a pass that
  // wrote there refreshed the very stamp its next pass judged by.
  const logLine = (msg: string) => {
    try {
      fs.appendFileSync(
        path.join(CONFIG_DIR, WATCHDOG_LOG_FILENAME),
        `[${new Date().toISOString()}] [watchdog] ${msg}\n`,
      );
    } catch {}
  };
  const daemonPlist = path.join(
    process.env.HOME || "",
    "Library",
    "LaunchAgents",
    `${DAEMON_LAUNCHD_LABEL}.plist`,
  );
  const supervised = platform === "darwin" && fs.existsSync(daemonPlist);
  const { executablePath, args } = getDaemonExecInfo();
  const launcher = supervised
    ? await fs.promises
        .readFile(path.join(CONFIG_DIR, DAEMON_LAUNCHER_FILENAME), "utf-8")
        .catch(() => "")
    : "";
  const mayUpgradeDaemon =
    !supervised || daemonLauncherMatchesCommand(launcher, executablePath, args);

  // 1. Report crash loop info if crash file exists
  if (fs.existsSync(CRASH_FILE)) {
    try {
      const crashes = JSON.parse(fs.readFileSync(CRASH_FILE, "utf-8"));
      if (crashes.count > 3) {
        await fetch(`${siteUrl}/cli/log`, {
          method: "POST",
          signal: AbortSignal.timeout(10_000),
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            api_token: config.auth_token,
            level: "error",
            message: `CRASH LOOP: ${crashes.count} crashes since ${new Date(crashes.firstCrash).toISOString()}, watchdog reporting`,
            metadata: { error_code: "crash_loop" },
            cli_version: version,
            platform: process.platform,
          }),
        }).catch(() => {});
      }
    } catch {}
  }

  // 2. Check if daemon is alive (process exists AND event loop is responsive)
  let daemonAlive = false;
  let daemonPid = 0;
  if (fs.existsSync(PID_FILE)) {
    try {
      daemonPid = parseInt(fs.readFileSync(PID_FILE, "utf-8").trim(), 10);
      if (daemonPid > 0) {
        process.kill(daemonPid, 0);
        daemonAlive = true;
      }
    } catch {
      daemonAlive = false;
    }
  }

  const sendWatchdogLog = async (level: string, message: string) => {
    await fetch(`${siteUrl}/cli/log`, {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_token: config.auth_token,
        level,
        message,
        cli_version: `${version}-watchdog`,
        platform: process.platform,
      }),
    }).catch(() => {});
  };

  // 2b. If process is alive, check if event loop is actually responsive.
  // The tick freezes during system sleep exactly like a wedged loop, and this
  // pass usually runs before the woken daemon's 30s stamp interval fires — so a
  // stale tick only counts when our OWN start-to-start gap shows we've been
  // continuously awake (see daemonTickStale). Killing on tick age alone SIGKILLed
  // a healthy daemon on nearly every wake of a napping laptop.
  const passStampPath = path.join(CONFIG_DIR, WATCHDOG_PASS_STAMP_FILENAME);
  const passNow = Date.now();
  let prevPass = 0;
  try {
    prevPass =
      parseInt(fs.readFileSync(passStampPath, "utf-8").trim(), 10) || 0;
  } catch {}
  try {
    fs.writeFileSync(passStampPath, String(passNow));
  } catch {}
  const passGap = prevPass > 0 ? passNow - prevPass : null;
  // A wedged verdict on ONE pass only arms; the kill needs the next pass to
  // agree and the hang marker to show no self recovery in between (see
  // watchdogKillVerdict in supervision.ts for why: three recorded stalls of 50
  // to 138s that all resumed on their own). Any pass that is not wedged clears
  // the arm, which is what keeps a sleep wake from ever counting as one of the two.
  if (daemonAlive && daemonPid > 0) {
    try {
      const state = readDaemonState();
      const lastTick = state.lastHeartbeatTick || state.lastWatchdogCheck || 0;
      const staleness = passNow - lastTick;
      let logAgeMs: number | null = null;
      let wedged = false;
      if (lastTick > 0 && staleness > DAEMON_HEARTBEAT_STALE_MS) {
        try {
          logAgeMs =
            passNow - fs.statSync(path.join(CONFIG_DIR, "daemon.log")).mtimeMs;
        } catch {}
        wedged = daemonTickStale(staleness, passGap, logAgeMs);
      }
      const verdict = watchdogKillVerdict({
        wedged,
        pid: daemonPid,
        tick: lastTick,
        now: passNow,
        armed: readWedgedPassStamp(CONFIG_DIR),
        marker: peekHangMarker(CONFIG_DIR),
      });
      if (verdict.action === "kill") {
        clearWedgedPassStamp(CONFIG_DIR);
        writeWatchdogKillMarker(
          {
            pid: daemonPid,
            unresponsiveMs: staleness,
            rule: verdict.rule,
            now: passNow,
          },
          CONFIG_DIR,
        );
        logLine(
          `Daemon PID ${daemonPid} is alive but event loop frozen for ${Math.round(staleness / 1000)}s: ${verdict.rule} (${verdict.reason}), killing`,
        );
        await sendWatchdogLog(
          "warn",
          `[LIFECYCLE] watchdog_kill: pid=${daemonPid} frozen=${Math.round(staleness / 1000)}s rule="${verdict.rule}" ${verdict.reason}`,
        );
        try {
          process.kill(daemonPid, 9);
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 1000));
        daemonAlive = false;
      } else if (verdict.action === "arm") {
        writeWedgedPassStamp(verdict.stamp, CONFIG_DIR);
        logLine(
          `Daemon PID ${daemonPid} tick stale ${Math.round(staleness / 1000)}s: ${verdict.reason}`,
        );
      } else {
        clearWedgedPassStamp(CONFIG_DIR);
        if (lastTick > 0 && staleness > DAEMON_HEARTBEAT_STALE_MS) {
          if (logAgeMs !== null && logAgeMs <= DAEMON_HEARTBEAT_STALE_MS) {
            logLine(
              `Daemon tick stale ${Math.round(staleness / 1000)}s but daemon.log written ${Math.round(logAgeMs / 1000)}s ago — busy, not wedged`,
            );
          } else {
            logLine(
              `Daemon tick stale ${Math.round(staleness / 1000)}s but watchdog pass gap ${passGap === null ? "unknown" : Math.round(passGap / 1000) + "s"} implies system sleep — deferring one cycle`,
            );
          }
        }
      }
    } catch {}
  } else {
    // No live daemon means no stall to count; a stale arm must not carry over
    // to the pid that replaces it.
    clearWedgedPassStamp(CONFIG_DIR);
  }

  // 3. Send heartbeat (keeps server aware even if daemon is dead)
  let commands: Array<{ id: string; command: string }> = [];
  let minCliVersion: string | undefined;
  try {
    const workerState = readDaemonState({ fresh: true });
    const response = await fetch(`${siteUrl}/cli/heartbeat`, {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_token: config.auth_token,
        version: daemonAlive ? version : `${version}-watchdog`,
        platform: process.platform,
        pid: 0,
        autostart_enabled: true,
        ...workerHealthFields(
          workerState.workerPoolHealth,
          workerState.probeHealth,
        ),
      }),
    });
    if (response.ok) {
      const data = await response.json();
      commands = data.commands || [];
      minCliVersion = data.min_cli_version;
    }
  } catch {}

  // 3b. Check min_cli_version -- if daemon binary is outdated, update it
  // This catches cases where the daemon's own checkForForcedUpdate failed or killed the daemon
  if (
    mayUpgradeDaemon &&
    minCliVersion &&
    compareVersions(version, minCliVersion) < 0 &&
    (config.auto_update === false || isManagedInstall())
  ) {
    logLine(
      `Binary outdated: current=${version} min=${minCliVersion}; ${isManagedInstall() ? "managed install, the MDM ships updates" : "automatic update is off"}, leaving it`,
    );
  } else if (
    mayUpgradeDaemon &&
    minCliVersion &&
    compareVersions(version, minCliVersion) < 0
  ) {
    logLine(
      `Binary outdated: current=${version} min=${minCliVersion}, updating...`,
    );
    await sendWatchdogLog(
      "info",
      `[LIFECYCLE] watchdog_update_start: current=${version} min=${minCliVersion}`,
    );
    const result = await performUpdate();
    if (result.success) {
      logLine("Watchdog update successful");
      await sendWatchdogLog(
        "info",
        `[LIFECYCLE] watchdog_update_complete: ${version} -> ${minCliVersion}`,
      );
      clearCrashCount();
      // Kill the running daemon so it restarts with the new binary
      if (daemonAlive && daemonPid > 0) {
        logLine(`Killing outdated daemon PID ${daemonPid}`);
        try {
          process.kill(daemonPid, 15);
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 2000));
        daemonAlive = false;
      }
    } else {
      logLine(`Watchdog update failed: ${result.error}`);
      await sendWatchdogLog(
        "warn",
        `[LIFECYCLE] watchdog_update_failed: current=${version} target>=${minCliVersion} error=${result.error}`,
      );
    }
  }

  // 3c. If daemon is alive but running an older version than the binary, kill it
  if (mayUpgradeDaemon && daemonAlive && daemonPid > 0) {
    try {
      const state = readDaemonState();
      const daemonVersion = state.runtimeVersion;
      // If runtimeVersion is missing, daemon predates this field -- assume outdated if min_cli_version is set
      const needsKill = daemonVersion
        ? compareVersions(daemonVersion, version) < 0
        : !!(minCliVersion && compareVersions(version, minCliVersion) >= 0);
      if (needsKill) {
        logLine(
          `Daemon running v${daemonVersion || "unknown"} but binary is v${version}, killing to upgrade`,
        );
        await sendWatchdogLog(
          "info",
          `[LIFECYCLE] watchdog_version_mismatch: daemon=${daemonVersion || "unknown"} binary=${version}, killing`,
        );
        try {
          process.kill(daemonPid, 15);
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 2000));
        daemonAlive = false;
      }
    } catch {}
  }

  // 4. If daemon is dead, restart it — unless it declared its own exit terminal.
  // The shell watchdog makes the same check before kickstart; this is the same
  // rule for the compiled pass, which is what actually spawns the daemon in a
  // binary install (supervision.ts EXIT_DO_NOT_RESTART).
  const blockedReason = !daemonAlive ? noRestartReason(CONFIG_DIR) : null;
  if (blockedReason) {
    logLine(
      `Daemon exited ${EXIT_DO_NOT_RESTART} (do not restart): ${blockedReason} — fix it and run 'cast start'`,
    );
    return;
  }
  if (!daemonAlive) {
    logLine("Daemon not running, restarting...");

    if (supervised) {
      const domain = `gui/${process.getuid!()}`;
      const job = await readLaunchdDaemonJobAsync();
      if (!job.loaded) {
        await _execFileAsync("launchctl", ["bootstrap", domain, daemonPlist], {
          timeout: 5000,
        });
      }
      await _execFileAsync(
        "launchctl",
        ["kickstart", `${domain}/${DAEMON_LAUNCHD_LABEL}`],
        { timeout: 5000 },
      );
      return;
    }

    // Handle force_update before restart so daemon starts with new binary
    const updateCmd = commands.find((c) => c.command === "force_update");
    if (updateCmd) {
      logLine("Force update pending, updating before restart...");
      const result = await performUpdate();
      // Report result
      await fetch(`${siteUrl}/cli/command-result`, {
        method: "POST",
        signal: AbortSignal.timeout(10_000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          api_token: config.auth_token,
          command_id: updateCmd.id,
          result: result.success ? "Updated by watchdog" : undefined,
          error: result.success
            ? undefined
            : `Watchdog update failed: ${result.error}`,
        }),
      }).catch(() => {});
      if (result.success) {
        logLine("Update successful");
        clearCrashCount();
      }
      commands = commands.filter((c) => c.id !== updateCmd.id);
    }

    // Mark remaining commands as executed (daemon will get fresh ones on reconnect)
    for (const cmd of commands) {
      await fetch(`${siteUrl}/cli/command-result`, {
        method: "POST",
        signal: AbortSignal.timeout(10_000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          api_token: config.auth_token,
          command_id: cmd.id,
          result: `Handled by watchdog (daemon was dead): restarting`,
        }),
      }).catch(() => {});
    }

    // Spawn daemon
    clearCrashCount();
    try {
      const child = spawn(executablePath, args, {
        detached: true,
        stdio: "ignore",
        env: { ...process.env, CODECAST_RESTART: "1" },
      });
      child.unref();
      logLine("Daemon restarted");
    } catch (err) {
      logLine(`Failed to restart daemon: ${err}`);
    }
  } else if (commands.some((c) => c.command === "force_update")) {
    // Daemon is alive but has pending force_update -- it should handle it via subscription
    // But if it hasn't within reasonable time, the watchdog can nudge by sending SIGUSR1
    logLine(
      "Daemon alive with pending force_update, daemon should handle via subscription",
    );
  }
}
function getDaemonExecInfo(): { executablePath: string; args: string[] } {
  return selfExecInfo("_daemon");
}

const daemonCommandDeps: DaemonCommandDeps = {
  bootId: BOOT_ID,
  copyShutdown: copyShutdown.signal,
  accountLifecycleGate,
  get activeConfig() {
    return activeConfig;
  },
  applyServerSyncSettings,
  appServerConversations,
  buildCodexStableContext,
  buildReverseConversationCache,
  captureTmuxLiveState,
  get claudeSdkBackend() {
    return claudeSdkBackend;
  },
  clearConversationResumeState,
  cloneCheckout,
  cloudAgents,
  cloudSpawnInFlight,
  get codexAppServerInstance() {
    return codexAppServerInstance;
  },
  collectGitSweepTargets,
  computeLocalProjectRoots,
  CONFIG_DIR,
  createWorktree,
  currentAgentStatus,
  get daemonVersion() {
    return daemonVersion;
  },
  detectSessionAgentType,
  discardPrimedClaim,
  disclaimPrefix,
  discoverAndLinkSession,
  dropClaim,
  EDITED_IN_CODECAST,
  ensureManagedSessionHeartbeat,
  fencedTarget,
  fetchFolderFromPeers,
  findActiveTurnForThread,
  findSessionProcess,
  FLEET_REREAD_WAIT_MS,
  flushRemoteLogs,
  forgetProcessedCommand,
  getInitialManagedSessionId,
  hibernateSessionNow,
  holdClaim,
  hookListening,
  get hookServerPort() {
    return hookServerPort;
  },
  hostReports,
  invalidateLocalProjectRoots,
  isAutostartEnabled,
  killConversationBackends,
  killConversationBackendsForAgentSwitch,
  killLocalPanesForConversation,
  killTmuxSessionAndTree,
  lastHookStatus,
  launchWorkflowRun,
  liveSyncJobs,
  log,
  logConvexFailure,
  logLifecycle,
  logWarn,
  maintainCcUsageSnapshots,
  maintainCodexUsageSnapshot,
  MINT_FLOW_TMUX,
  mintFlow,
  mintUrlPath,
  observePaneInput,
  observeSessionInput,
  ownedByAnotherDevice,
  get pacedAccountRevive() {
    return pacedAccountRevive;
  },
  parsePermissionModeFooter,
  patchConfig,
  pendingAgentSwitches,
  PERMISSION_MODES,
  persistAppServerThreadRegistrations,
  persistedAppServerThreads,
  platform,
  pushCredentialToRemoteHosts,
  pushProviderKeysToRemoteHosts,
  readConfig,
  readConversationCache,
  readDaemonState,
  readyCodexAppServer,
  recordObservedPermissionMode,
  recordProjectMapping,
  refreshLocalProjectRoots,
  registerAppServerConversation,
  registerManagedStartedSession,
  republishLineProfileSoon,
  resolveCommandSessionId,
  resolveLocalRepo,
  resolveSessionCommandPane,
  restartDaemonProcess,
  resumeSessionCache,
  runApprovedCast,
  runCastCommand,
  runSelfUpdate,
  sanitizeBinaryArgs,
  sendHeartbeat,
  sessionProcessesOutsideTree,
  setTmuxSessionOption,
  stableLaunchOptions,
  stampCodexPaneAccount,
  startClaudeSdkSession,
  startGrokDirectSession,
  startCodexThreadThenRecordStableContext,
  startedSessionTmux,
  startLoginFlow,
  startMigrateChild,
  startMigrationRunner,
  startMintFlow,
  stepPermissionMode,
  stopLocalSessionBackends,
  stopSessionProcessesOutsideTree,
  submitLoginCode,
  SWITCH_CONTINUE_SPACING_MS,
  switchConversationBackend,
  get syncServiceRef() {
    return syncServiceRef;
  },
  syncStats,
  takePrimedClaim,
  takeTurnSnapshot,
  teardownConversationBackendsLive,
  terminalToken,
  tmuxExec,
  tmuxSessionsCreatedBy,
  touchHostActivity,
  turnClaims,
  turnCompletedAtFor,
  turnStartedAtFor,
  typeIntoPane,
  validatePath,
  verifyProviderKey,
  withPanePermissionModeLock,
  writeGrokStableRulesFile,
  set pacedAccountRevive(value) {
    pacedAccountRevive = value;
  },
};

// Only run directly if executed as the main module (not when imported)
if (
  import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith("daemon.js")
) {
  daemonStarted = true;
  main().catch((err) => {
    logError(
      "Fatal error",
      err instanceof Error ? err : new Error(String(err)),
    );
    flushRemoteLogs().finally(() => process.exit(1));
  });
}

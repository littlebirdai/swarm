import type { ReadyBinding } from "@codecast/agent-clients/executionBinding";
import type { AttachedFileRef } from "@codecast/daemon/fileAttachment";
import type { OwnedBootRegistrationOptions } from "./boot-registration.js";
import type { CodexOwnedPilot } from "./codex-owned-pilot.js";
import type { ExecutionConvexTransport } from "./convexControlPlane.js";
import type { RuntimeDriver, RuntimeDriverRegistry } from "./driver.js";
import type { FencedStartGate } from "./fenced-start-gate.js";
import type { OwnedLaunchEdge } from "./fenced-handoff.js";
import type { ExecutionOperationJournal } from "./local-journal.js";

export interface DaemonExecutionRuntimeOptions {
  transport: ExecutionConvexTransport;
  ownerDeviceId: string;
  ownedPilot?: CodexOwnedPilot;
  drivers: RuntimeDriverRegistry | readonly RuntimeDriver[];
  journal?: ExecutionOperationJournal;
  journalDirectory?: string;
  daemonBootId?: string;
  resolveImage?: (storageId: string) => Promise<string | null>;
  resolveFile?: (ref: AttachedFileRef) => Promise<string | null>;
  onLog?: (message: string) => void;
  projectRoots?: () => Promise<readonly string[]>;
  processLockDirectory?: string;
  ownedEdge?: OwnedLaunchEdge;
  reportStuck?: OwnedBootRegistrationOptions["reportStuck"];
  startGate?: FencedStartGate;
}

export type PilotPoll = {
  binding: ReadyBinding;
  pilot: CodexOwnedPilot;
  timer?: ReturnType<typeof setTimeout>;
  timerToken: number;
  sendNew: boolean;
  awaitingSuccessor: boolean;
  resumeRequested: boolean;
  resumeGeneration: number;
  singleClaimAttempt: boolean;
  leaseRetry?: { attempts: number; delayMs: number };
};

import type { OwnedLaunchEdge } from "./fenced-handoff.js";
import {
  OWNED_AGENTS,
  type OwnedAgentStatus,
  type OwnedAgent,
} from "@codecast/agent-clients/executionBinding";
import type { ConvexExecutionControlPlane } from "./convexControlPlane.js";
import type { OwnedProfileSet } from "./driver.js";
import type { ExecutionOperationJournal } from "./local-journal.js";

type BootRegistration =
  | { state: "starting" | "stopped" }
  | { state: "dirty" | "in_flight" | "clean"; number: number; seq: number };

type BootEvent =
  | { type: "started"; number: number }
  | { type: "send" }
  | { type: "reply"; seq: number; accepted: boolean }
  | { type: "stop" };

function transitionBoot(
  state: BootRegistration,
  event: BootEvent,
): BootRegistration {
  if (event.type === "stop") return { state: "stopped" };
  if (state.state === "stopped") return state;
  if (event.type === "started")
    return { state: "dirty", number: event.number, seq: 0 };
  if (!("number" in state)) return state;
  if (event.type === "send")
    return { ...state, state: "in_flight", seq: state.seq + 1 };
  if (event.seq !== state.seq) return state;
  return { ...state, state: event.accepted ? "clean" : "dirty" };
}

export type OwnedBootRegistrationOptions = {
  controlPlane: ConvexExecutionControlPlane;
  ownerDeviceId: string;
  daemonBootId: string;
  profiles?: OwnedProfileSet;
  ownedAgents: () => OwnedAgent[];
  onLog: (message: string) => void;
  onAccept: () => void;
  onStale: () => void;
  projectRoots?: () => Promise<readonly string[]>;
  processLockDirectory?: string;
  ownedEdge?: OwnedLaunchEdge;
  reportStuck?: (
    id: string,
    epoch: number,
    pid: number,
    worktree?: string,
    clear?: boolean,
  ) => Promise<void>;
  journal: ExecutionOperationJournal;
};

export class OwnedBootRegistration {
  private registration: BootRegistration = { state: "starting" };
  private timer?: ReturnType<typeof setTimeout>;
  private delay = 1_000;
  private reconciliationTimer?: ReturnType<typeof setTimeout>;
  private workFeedStarted = false;
  private lastSnapshot = "";

  constructor(private readonly options: OwnedBootRegistrationOptions) {}

  async allocate(): Promise<void> {
    if (this.registration.state === "stopped") return;
    const { controlPlane, ownerDeviceId, daemonBootId } = this.options;
    const number = await controlPlane.startBoot(ownerDeviceId, daemonBootId);
    this.registration = transitionBoot(this.registration, {
      type: "started",
      number,
    });
    void this.register(
      OWNED_AGENTS.map((agent) => ({ agent, status: "probing" })),
    );
  }

  async probe(): Promise<void> {
    const {
      profiles,
      daemonBootId,
      processLockDirectory,
      projectRoots,
      journal,
      onLog,
    } = this.options;
    if (!profiles || this.registration.state === "stopped") return;
    const { reconcileOwnedWorktreeLocks, worktreeReconciliationDone } =
      await import("./owned-worktree.js");
    const projects = [
      ...(await (projectRoots?.() ?? Promise.resolve([]))),
      ...journal.list().map(({ target }) => target.projectPath),
    ];
    await reconcileOwnedWorktreeLocks(
      projects,
      daemonBootId,
      processLockDirectory,
      async (id, epoch, pid, worktree, clear) => {
        await this.options.reportStuck?.(id, epoch, pid, worktree, clear);
        if (clear && this.workFeedStarted) this.options.onAccept();
      },
    );
    profiles.onChange = () => this.reportChange();
    void worktreeReconciliationDone()
      .then((done) => {
        if (!done || this.registration.state === "stopped") return;
        void this.confirmReconciliation(1_000);
      })
      .catch((error) =>
        onLog(
          `[fenced-execution] lock reconciliation failed: ${String(error)}`,
        ),
      );
    await profiles.checkVersions();
    this.reportChange();
  }

  startWorkFeed(): void {
    this.workFeedStarted = true;
    this.options.onAccept();
  }

  stop(): void {
    this.registration = transitionBoot(this.registration, { type: "stop" });
    clearTimeout(this.timer);
    clearTimeout(this.reconciliationTimer);
    this.options.profiles?.stop();
  }

  private async confirmReconciliation(delay: number): Promise<void> {
    const { ownedEdge, ownerDeviceId, daemonBootId, onLog } = this.options;
    if (!ownedEdge || this.registration.state === "stopped") return;
    try {
      await ownedEdge("boot.reconciled", {
        v: 1,
        machine: ownerDeviceId,
        boot: daemonBootId,
      });
      if (this.workFeedStarted) this.options.onAccept();
    } catch (error) {
      onLog(
        `[fenced-execution] lock reconciliation acknowledgment failed: ${String(error)}`,
      );
      this.reconciliationTimer = setTimeout(
        () => void this.confirmReconciliation(Math.min(delay * 2, 60_000)),
        delay,
      ).unref();
    }
  }

  private statuses(): OwnedAgentStatus[] {
    const statuses =
      this.options.profiles?.agentStatuses() ??
      OWNED_AGENTS.map((agent) => ({ agent, status: "probing" as const }));
    const owned = this.options.ownedAgents();
    return statuses.map((state) =>
      state.status === "owned" && !owned.includes(state.agent)
        ? {
            agent: state.agent,
            status: "failed",
            message: "Owned driver is unavailable",
          }
        : state,
    );
  }

  private reportChange(): void {
    const statuses = this.statuses();
    if (JSON.stringify(statuses) !== this.lastSnapshot)
      void this.register(statuses);
  }

  private async register(agentStatuses: OwnedAgentStatus[]): Promise<void> {
    clearTimeout(this.timer);
    const state = (this.registration = transitionBoot(this.registration, {
      type: "send",
    }));
    if (state.state !== "in_flight") return;
    const {
      controlPlane,
      ownerDeviceId,
      daemonBootId,
      onLog,
      onStale,
      onAccept,
    } = this.options;
    this.lastSnapshot = JSON.stringify(agentStatuses);
    try {
      const status = await controlPlane.registerBoot({
        ownerDeviceId,
        daemonBootId,
        bootNumber: state.number,
        seq: state.seq,
        agentStatuses,
      });
      if (this.registration !== state) return;
      if (status !== "accepted")
        throw new Error("The latest boot registration was superseded");
      this.registration = transitionBoot(state, {
        type: "reply",
        seq: state.seq,
        accepted: true,
      });
      this.delay = 1_000;
      if (this.workFeedStarted) onAccept();
    } catch (error) {
      if (this.registration.state === "stopped") return;
      const failure = error as { code?: string; data?: { code?: string } };
      if (
        failure.data?.code === "stale_boot" ||
        failure.code === "stale_boot"
      ) {
        this.stop();
        onLog("[fenced-execution] A newer daemon owns this device");
        onStale();
        return;
      }
      if (this.registration !== state) return;
      this.registration = transitionBoot(state, {
        type: "reply",
        seq: state.seq,
        accepted: false,
      });
      const deadline = performance.now() + this.delay;
      this.delay = Math.min(this.delay * 2, 60_000);
      this.timer = setTimeout(
        () => void this.register(this.statuses()),
        deadline - performance.now(),
      ).unref();
      onLog(`[fenced-execution] boot registration failed: ${String(error)}`);
    }
  }
}

export type ExecutionBootMutationName =
  | "startExecutionDaemonBoot"
  | "registerExecutionDaemonBoot";

import * as path from "node:path";
import { STEER_BATON_CAPABILITY } from "@codecast/edge-contract";
import { randomUUID } from "node:crypto";
import {
  FENCED_EXECUTION_PROTOCOL_VERSION,
  FENCED_RUNTIME_CAPABILITIES,
  OWNED_RUNTIMES,
  type OwnedAgent,
  type ReadyBinding,
} from "@codecast/agent-clients/executionBinding";
import { ConvexExecutionControlPlane } from "./convexControlPlane.js";
import { ExecutionCoordinator } from "./coordinator.js";
import {
  isOwnedBinding,
  RuntimeDriverRegistry,
  type RuntimeDriver,
} from "./driver.js";
import {
  FileExecutionOperationJournal,
  type ExecutionOperationJournal,
} from "./local-journal.js";
import type { EnsureBindingRequest } from "./types.js";
import { type AttachedFileRef } from "@codecast/daemon/fileAttachment";
import type { ExecutionConvexTransport } from "./convexControlPlane.js";
import {
  CodexPilotLeaseBusy,
  type CodexOwnedPilot,
} from "./codex-owned-pilot.js";
import {
  createLazyOwnedPromptPump,
  type LazyOwnedPromptPump,
} from "./codex-pilot-settings.js";
import { PILOT_RESUME_BUSY_ERROR } from "./codex-pilot-cleanup.js";
import {
  OWNED_CODEX_CHILD_SWEEP_MS,
  activeChildKeys,
  type OwnedInterruptRequest,
} from "./codex-owned-children.js";
import {
  drainFencedRuntimeWork,
  handOffToSuccessor,
  prepareOwnedHandoff,
  prepareFencedText,
  processExecutionItems,
  readyWorkBindings,
  retireOwnedWorktrees,
  type OwnedLaunchEdge,
  isStoppedConversationError,
} from "./fenced-handoff.js";
import { defaultConfigDir } from "../config/configDir.js";
import {
  parseExecutionFeed,
  parseWork,
  type ExecutionWorkItem,
} from "./work-feed-parser.js";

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
  reportStuck?: import("./boot-registration.js").OwnedBootRegistrationOptions["reportStuck"];
}

const maxPilotLeaseRetries = 8;
const maxPilotLeaseRetryDelayMs = 30_000;

export class DaemonExecutionRuntime {
  readonly daemonBootId: string;
  readonly controlPlane: ConvexExecutionControlPlane;
  readonly coordinator: ExecutionCoordinator;
  readonly drivers: RuntimeDriverRegistry;
  private readonly ownerDeviceId: string;
  private readonly ownedPilot?: CodexOwnedPilot;
  private readonly resolveImage?: DaemonExecutionRuntimeOptions["resolveImage"];
  private readonly resolveFile?: DaemonExecutionRuntimeOptions["resolveFile"];
  private readonly onLog: (message: string) => void;
  private unsubscribe?: () => void;
  private stopped = false;
  private bootRegistration?: import("./boot-registration.js").OwnedBootRegistration;
  private readonly bootOptions: Pick<
    DaemonExecutionRuntimeOptions,
    "projectRoots" | "processLockDirectory" | "ownedEdge" | "reportStuck"
  >;
  private readonly journal: ExecutionOperationJournal;
  private workChain: Promise<void> = Promise.resolve();
  private activeChildren: ReadonlySet<string> = new Set();
  private childSweep?: ReturnType<typeof setInterval>;
  private retirementRetry?: ReturnType<typeof setTimeout>;
  private promptPump?: LazyOwnedPromptPump;
  private readonly deferredWakes = new Map<
    string,
    {
      timer: ReturnType<typeof setTimeout>;
      notBeforeMs: number;
      item: ExecutionWorkItem;
    }
  >();
  private readonly pilotPolls = new Map<
    string,
    {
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
    }
  >();

  constructor(options: DaemonExecutionRuntimeOptions) {
    this.daemonBootId = options.daemonBootId ?? randomUUID();
    this.ownerDeviceId = options.ownerDeviceId;
    this.ownedPilot = options.ownedPilot;
    this.resolveImage = options.resolveImage;
    this.resolveFile = options.resolveFile;
    this.onLog = options.onLog ?? (() => {});
    this.controlPlane = new ConvexExecutionControlPlane(options.transport);
    this.drivers =
      options.drivers instanceof RuntimeDriverRegistry
        ? options.drivers
        : new RuntimeDriverRegistry(options.drivers);
    this.bootOptions = {
      projectRoots: options.projectRoots,
      processLockDirectory: options.processLockDirectory,
      ownedEdge: options.ownedEdge,
      reportStuck: options.reportStuck,
    };
    const journal = (this.journal =
      options.journal ??
      new FileExecutionOperationJournal(
        options.journalDirectory ??
          path.join(defaultConfigDir(), "execution-journal"),
      ));
    this.ownedPilot?.useReceiptJournal(
      journal.deliveryReceipts,
      journal.steerJournal,
    );
    if (this.ownedPilot)
      this.promptPump = createLazyOwnedPromptPump({
        pilot: this.ownedPilot,
        machine: this.ownerDeviceId,
        boot: this.daemonBootId,
        onLog: this.onLog,
      });
    this.coordinator = new ExecutionCoordinator({
      controlPlane: this.controlPlane,
      drivers: this.drivers,
      journal,
    });
  }

  private ownedAgents(): OwnedAgent[] {
    return (this.ownedPilot?.ownedAgents() ?? []).filter((agent) =>
      this.drivers.supports(
        agent,
        OWNED_RUNTIMES[agent].transport,
        STEER_BATON_CAPABILITY,
      ),
    );
  }

  private handshake() {
    return {
      ownerDeviceId: this.ownerDeviceId,
      daemonBootId: this.daemonBootId,
      protocolVersion: FENCED_EXECUTION_PROTOCOL_VERSION,
      capabilities: [...FENCED_RUNTIME_CAPABILITIES],
    };
  }

  private refreshWorkFeed(): void {
    if (this.stopped) return;
    this.unsubscribe?.();
    const handshake = this.handshake();
    this.unsubscribe = this.controlPlane.subscribeExecutionWork(
      handshake,
      (value) => {
        void this.applyWorkFeed(value).catch((error) =>
          this.onLog(`[fenced-execution] work update failed: ${String(error)}`),
        );
      },
    );
  }

  async start(): Promise<void> {
    if (this.stopped || this.bootRegistration) return;
    const { OwnedBootRegistration } = await import("./boot-registration.js");
    if (this.stopped || this.bootRegistration) return;
    const boot = new OwnedBootRegistration({
      controlPlane: this.controlPlane,
      ownerDeviceId: this.ownerDeviceId,
      daemonBootId: this.daemonBootId,
      profiles: this.ownedPilot?.profiles,
      ownedAgents: () => this.ownedAgents(),
      onLog: this.onLog,
      onAccept: () => this.refreshWorkFeed(),
      onStale: () => {
        void this.stop();
      },
      ...this.bootOptions,
      journal: this.journal,
    });
    this.bootRegistration = boot;
    try {
      await boot.allocate();
    } catch (error) {
      this.bootRegistration = undefined;
      throw error;
    }
    if (this.stopped) return;
    try {
      this.promptPump?.start();
      await boot.probe();
      if (this.stopped) return;
      await this.applyWorkFeed(
        await this.controlPlane.listExecutionWork(this.handshake()),
      );
      boot.startWorkFeed();
      if (this.stopped) return;
      this.childSweep = setInterval(() => {
        this.workChain = this.workChain
          .then(() =>
            this.stopped
              ? undefined
              : this.ownedPilot?.children.retain(this.activeChildren),
          )
          .catch((error) =>
            this.onLog(`[owned-codex] child sweep failed: ${String(error)}`),
          );
      }, OWNED_CODEX_CHILD_SWEEP_MS).unref();
    } catch (error) {
      boot.startWorkFeed();
      this.onLog(`[fenced-execution] startup work failed: ${String(error)}`);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.bootRegistration?.stop();
    this.ownedPilot?.markStopped();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.clearAllTimers();
    await this.workChain;
    this.clearAllTimers();
    await this.promptPump?.close().catch((error) => this.onLog(String(error)));
    await this.ownedPilot
      ?.closeAll()
      .catch((error) => this.onLog(String(error)));
  }

  async forgetConversation(conversationId: string): Promise<void> {
    this.stopPilotPoll(conversationId);
    this.cancelDeferredWake(conversationId);
    await this.ownedPilot?.children.closeConversation(conversationId);
    this.ownedPilot?.forgetConversation(conversationId);
  }

  interruptConversation(id: string, req: OwnedInterruptRequest) {
    return (
      this.ownedPilot?.interruptConversation(id, req) ?? Promise.resolve(null)
    );
  }

  private async applyWorkFeed(value: unknown): Promise<void> {
    if (this.stopped) return;
    const { work, pendingWorktreeRetirements } = parseExecutionFeed(value);
    void this.ownedPilot
      ?.checkVersions()
      .catch((error) => this.onLog(String(error)));
    const next = this.workChain.then(async () => {
      await this.processItems(work);
      if (this.stopped) return;
      await this.reconcileWork(work).catch((error) =>
        this.onLog(String(error)),
      );
      clearTimeout(this.retirementRetry);
      const retired = await retireOwnedWorktrees({
        retirements: pendingWorktreeRetirements,
        work,
        pilot: this.ownedPilot,
        edge: this.bootOptions.ownedEdge,
        machine: this.ownerDeviceId,
        boot: this.daemonBootId,
        log: this.onLog,
      });
      if (!retired)
        this.retirementRetry = setTimeout(
          () => this.refreshWorkFeed(),
          1000,
        ).unref();
    });
    this.workChain = next.catch(() => {});
    return next;
  }

  private async reconcileWork(work: ExecutionWorkItem[]): Promise<void> {
    this.activeChildren = activeChildKeys(work);
    const present = new Set(work.map((item) => item.conversationId));
    for (const id of [...this.pilotPolls.keys()])
      if (!present.has(id)) this.stopPilotPoll(id);
    for (const id of [...this.deferredWakes.keys()])
      if (!present.has(id)) this.cancelDeferredWake(id);
    await this.ownedPilot?.children.retain(this.activeChildren);
  }

  private clearAllTimers(): void {
    clearInterval(this.childSweep);
    clearTimeout(this.retirementRetry);
    for (const id of [...this.pilotPolls.keys()]) this.stopPilotPoll(id);
    for (const id of [...this.deferredWakes.keys()])
      this.cancelDeferredWake(id);
  }

  processWorkUpdate(value: unknown): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const work = parseWork(value);
    const next = this.workChain.then(async () => {
      await this.ownedPilot?.checkVersions();
      if (this.stopped) return;
      await this.processItems(work);
    });
    this.workChain = next.catch(() => {});
    return next;
  }

  private processItems(work: ExecutionWorkItem[]): Promise<void> {
    return processExecutionItems(
      work,
      (item) => {
        if (item.pendingPromptAnswerId) this.promptPump?.wake();
        return this.processItem(item);
      },
      async (item, error) => {
        if (isStoppedConversationError(error)) return;
        this.onLog(
          `[owned-codex] work failed for ${item.conversationId}: ${String(error)}`,
        );
        if (
          !item.bindings.some(
            ({ binding, state }) =>
              state === "ready" && binding && isOwnedBinding(binding),
          )
        )
          await this.ownedPilot
            ?.reportStartError(item.conversationId, item.currentEpoch, error)
            .catch(() => {});
      },
      () => this.stopped,
    );
  }

  private readonly drainLegacy = (
    binding: ReadyBinding,
    request: EnsureBindingRequest,
  ) =>
    drainFencedRuntimeWork(
      this,
      binding,
      request,
      this.resolveFile,
      this.resolveImage,
    );

  private async processItem(item: ExecutionWorkItem): Promise<void> {
    if (this.stopped) return;
    this.ownedPilot?.pruneParkedEpochs(item.conversationId, item.currentEpoch);
    const moveSource = item.moveSource;
    if (moveSource) {
      this.stopPilotPoll(item.conversationId);
      this.cancelDeferredWake(item.conversationId);
      const source = item.bindings.find(
        ({ binding }) => binding?.epoch === moveSource.epoch,
      )?.binding;
      if (source)
        await this.ownedPilot?.stopSourceForMove(source, moveSource.moveId);
      return;
    }
    const deferred = this.deferredWakes.get(item.conversationId);
    if (deferred && deferred.item.currentEpoch < item.currentEpoch) {
      this.cancelDeferredWake(item.conversationId);
    }
    const handoff = await prepareOwnedHandoff({
      item,
      bootId: this.daemonBootId,
      controlPlane: this.controlPlane,
      coordinator: this.coordinator,
      pilot: this.ownedPilot,
      prepareText: (text) => prepareFencedText(text, this.resolveFile),
      stopPolling: () => this.stopPilotPoll(item.conversationId),
    });
    if (handoff?.kind === "wait") {
      this.scheduleDeferredWake(item, Date.now() + 1_000);
      return;
    }
    const stoppedPredecessor = handoff?.binding;
    const successorFromIntent = item.pendingIntent
      ? await this.coordinator.ensureBinding(item.pendingIntent.request)
      : undefined;
    if (this.stopped) return;

    const ready = await readyWorkBindings({
      item,
      coordinator: this.coordinator,
      bootId: this.daemonBootId,
      stoppedPredecessor,
      stopped: () => this.stopped,
      log: this.onLog,
    });
    if (this.stopped) return;
    if (successorFromIntent && item.pendingIntent) {
      ready.set(successorFromIntent.epoch, {
        binding: successorFromIntent,
        request: item.pendingIntent.request,
        state: "ready",
      });
    }

    const current = ready.get(item.currentEpoch);
    const currentOwned =
      current !== undefined && isOwnedBinding(current.binding);
    const pendingEpoch =
      item.pendingEpoch ?? item.pendingIntent?.request.target.epoch;
    const successor =
      pendingEpoch === undefined ? undefined : ready.get(pendingEpoch);
    const policy = item.pendingPolicy ?? item.pendingIntent?.policy;

    if (current?.state !== "ready") {
      this.stopPilotPoll(item.conversationId);
      if (!(current && successor && policy)) {
        this.ownedPilot?.forgetConversation(item.conversationId);
      }
    }

    const wake =
      currentOwned && current?.state === "ready"
        ? await this.ownedPilot?.resumePilotFor(
            current.request,
            item.resumeGeneration,
            item.nextDeliverySequence,
            item.restartGeneration,
          )
        : undefined;
    if (this.stopped) return;
    if (wake?.kind === "defer") {
      this.scheduleDeferredWake(item, wake.notBeforeMs);
    }
    const pilot = wake?.kind === "wake" ? wake.pilot : undefined;
    if (current?.state === "ready" && pilot?.owns(current.binding)) {
      const { conversationId } = current.binding;
      this.cancelDeferredWake(conversationId);
      const awaitingSuccessor = Boolean(successor && policy);
      const sendNew = !awaitingSuccessor || policy === "drain-current";
      const generation = item.resumeGeneration ?? 0;
      let poll = this.pilotPolls.get(conversationId);
      if (
        poll?.pilot !== pilot ||
        poll.binding.epoch !== current.binding.epoch
      ) {
        this.stopPilotPoll(conversationId);
        poll = {
          binding: current.binding,
          pilot,
          timerToken: 0,
          awaitingSuccessor,
          sendNew,
          resumeRequested: false,
          resumeGeneration: generation,
          singleClaimAttempt: pilot.singleClaimAttempt,
        };
        this.pilotPolls.set(conversationId, poll);
      }
      poll.awaitingSuccessor = awaitingSuccessor;
      poll.sendNew = sendNew;
      poll.singleClaimAttempt = pilot.singleClaimAttempt;
      if (generation > poll.resumeGeneration) {
        poll.resumeGeneration = generation;
        if (poll.leaseRetry) {
          this.clearPilotPollTimer(poll);
          poll.leaseRetry = undefined;
        }
      }
      poll.resumeRequested ||= Boolean(item.resumeGeneration);
      if (poll.leaseRetry && poll.timer) return;
      let idle: boolean;
      let activated = false;
      try {
        await pilot.activate(current.binding, current.request);
        activated = true;
        poll.leaseRetry = undefined;
        if (this.stopped) return;
        idle = await pilot.drain(
          current.binding,
          this.coordinator,
          (text) => prepareFencedText(text, this.resolveFile),
          sendNew,
        );
      } catch (error) {
        if (poll.resumeRequested && error instanceof CodexPilotLeaseBusy) {
          if (
            !poll.singleClaimAttempt &&
            (poll.timer ||
              this.schedulePilotLeaseRetry(poll, current.request, error))
          )
            return;
          this.stopPilotPoll(conversationId);
          if (poll.singleClaimAttempt) {
            pilot.markParkFailure(error.retryAfterMs);
            await pilot.close().catch(() => {});
          } else {
            await this.failPilotLeaseRetry(pilot, current.binding, error);
          }
          return;
        }
        this.stopPilotPoll(conversationId);
        if (!activated && !(error instanceof CodexPilotLeaseBusy))
          await pilot.failOpen(current.binding, error).catch(() => {});
        if (!activated && !pilot.closed) {
          pilot.markParkFailure(
            error instanceof CodexPilotLeaseBusy
              ? error.retryAfterMs
              : undefined,
          );
          await pilot.close().catch(() => {});
        }
        throw error;
      }
      if (this.stopped) return;
      if (idle || pilot.closed) this.stopPilotPoll(conversationId);
      else if (!poll.timer)
        this.schedulePilotPoll(
          pilot,
          poll.binding,
          current.request,
          pilot.deliveryRetryDelayMs(),
        );
      if (!awaitingSuccessor || !idle) return;
    }

    if (current && successor && policy) {
      if (currentOwned) this.stopPilotPoll(current.binding.conversationId);
      try {
        await handOffToSuccessor(
          {
            controlPlane: this.controlPlane,
            drivers: this.drivers,
            drain: this.drainLegacy,
          },
          current,
          successor.binding,
          policy,
          currentOwned,
        );
      } catch (error) {
        await this.ownedPilot?.children.closeUnclaimed(
          item.conversationId,
          successor.binding.epoch,
        );
        throw error;
      }
      this.ownedPilot?.pruneParkedEpochs(
        item.conversationId,
        successor.binding.epoch,
      );
      const staleDeferred = this.deferredWakes.get(item.conversationId);
      if (
        staleDeferred &&
        staleDeferred.item.currentEpoch < successor.binding.epoch
      ) {
        this.cancelDeferredWake(item.conversationId);
      }
      if (successor.state === "ready" && !isOwnedBinding(successor.binding)) {
        await this.drainLegacy(successor.binding, successor.request);
      }
      return;
    }
    if (current?.state !== "ready") return;
    if (currentOwned) return;
    await this.drainLegacy(current.binding, current.request);
  }

  private cancelDeferredWake(conversationId: string): void {
    const wake = this.deferredWakes.get(conversationId);
    if (!wake) return;
    clearTimeout(wake.timer);
    this.deferredWakes.delete(conversationId);
  }

  private scheduleDeferredWake(
    item: ExecutionWorkItem,
    notBeforeMs: number,
  ): void {
    if (this.stopped) return;
    const existing = this.deferredWakes.get(item.conversationId);
    if (existing) {
      existing.item = item;
      if (existing.notBeforeMs === notBeforeMs) return;
      clearTimeout(existing.timer);
      this.deferredWakes.delete(item.conversationId);
    }
    const delayMs = Math.max(0, notBeforeMs - Date.now());
    const entry = {
      notBeforeMs,
      item,
      timer: setTimeout(() => {
        if (this.stopped) return;
        if (this.deferredWakes.get(item.conversationId) !== entry) return;
        this.deferredWakes.delete(item.conversationId);
        const next = this.workChain.then(async () => {
          if (this.stopped) return;
          try {
            await this.processItem(entry.item);
          } catch (error) {
            this.onLog(
              `[owned-codex] work failed for ${entry.item.conversationId}: ${String(error)}`,
            );
          }
        });
        this.workChain = next.catch(() => {});
      }, delayMs),
    };
    entry.timer.unref();
    this.deferredWakes.set(item.conversationId, entry);
  }

  private clearPilotPollTimer(
    poll: NonNullable<ReturnType<typeof this.pilotPolls.get>>,
  ): void {
    clearTimeout(poll.timer);
    poll.timer = undefined;
    poll.timerToken += 1;
  }

  private stopPilotPoll(conversationId: string): void {
    const poll = this.pilotPolls.get(conversationId);
    if (poll) this.clearPilotPollTimer(poll);
    this.pilotPolls.delete(conversationId);
    this.cancelDeferredWake(conversationId);
  }

  private schedulePilotLeaseRetry(
    poll: NonNullable<ReturnType<typeof this.pilotPolls.get>>,
    request: EnsureBindingRequest,
    error: CodexPilotLeaseBusy,
  ): boolean {
    if (this.stopped) return false;
    const attempts = (poll.leaseRetry?.attempts ?? 0) + 1;
    if (attempts > maxPilotLeaseRetries) return false;
    const delayMs = Math.min(
      maxPilotLeaseRetryDelayMs,
      Math.max(
        error.retryAfterMs,
        poll.leaseRetry ? poll.leaseRetry.delayMs * 2 : 250,
      ),
    );
    poll.leaseRetry = { attempts, delayMs };
    this.schedulePilotPoll(poll.pilot, poll.binding, request, delayMs);
    return true;
  }

  private async failPilotLeaseRetry(
    pilot: CodexOwnedPilot,
    binding: ReadyBinding,
    error: CodexPilotLeaseBusy,
  ): Promise<void> {
    await pilot
      .failResume(binding, PILOT_RESUME_BUSY_ERROR, error.retryAfterMs, () => {
        this.onLog(
          `[owned-codex] resume lease retry exhausted: ${String(error)}`,
        );
      })
      .catch((closeError) => {
        this.onLog(
          `[owned-codex] exhausted resume cleanup failed: ${String(closeError)}`,
        );
      });
  }

  private schedulePilotPoll(
    pilot: CodexOwnedPilot,
    binding: ReadyBinding,
    request: EnsureBindingRequest,
    delay = 2_000,
  ): void {
    if (this.stopped) return;
    const { conversationId } = binding;
    const poll = this.pilotPolls.get(conversationId);
    if (poll?.binding !== binding) return;
    if (pilot.closed) {
      this.stopPilotPoll(conversationId);
      return;
    }
    this.clearPilotPollTimer(poll);
    const token = poll.timerToken;
    poll.timer = setTimeout(() => {
      if (
        this.stopped ||
        this.pilotPolls.get(conversationId) !== poll ||
        poll.timerToken !== token
      )
        return;
      let entered = false;
      let activated = false;
      const next = this.workChain.then(async () => {
        if (
          this.stopped ||
          this.pilotPolls.get(conversationId) !== poll ||
          poll.timerToken !== token
        )
          return;
        entered = true;
        poll.timer = undefined;
        if (pilot.closed) {
          this.stopPilotPoll(conversationId);
          return;
        }
        await pilot.activate(binding, request);
        activated = true;
        poll.leaseRetry = undefined;
        if (this.stopped) return;
        const idle = await pilot.drain(
          binding,
          this.coordinator,
          (text) => prepareFencedText(text, this.resolveFile),
          poll.sendNew,
        );
        if (!idle || this.stopped) return;
        if (poll.awaitingSuccessor) {
          const work = parseWork(
            await this.controlPlane.listExecutionWork(this.handshake()),
          );
          if (this.stopped) return;
          const item = work.find(
            (item) => item.conversationId === conversationId,
          );
          if (item) return this.processItem(item);
        }
        this.stopPilotPoll(conversationId);
      });
      this.workChain = next.catch(async (error) => {
        if (!entered) return;
        const activePoll =
          !this.stopped &&
          this.pilotPolls.get(conversationId) === poll &&
          poll.timerToken === token;
        if (!activePoll) {
          this.onLog(`[owned-codex] delivery poll failed: ${String(error)}`);
          return;
        }
        if (
          poll.resumeRequested &&
          error instanceof CodexPilotLeaseBusy &&
          !poll.singleClaimAttempt &&
          this.schedulePilotLeaseRetry(poll, request, error)
        )
          return;
        this.stopPilotPoll(conversationId);
        if (poll.resumeRequested && error instanceof CodexPilotLeaseBusy) {
          if (poll.singleClaimAttempt) {
            pilot.markParkFailure(error.retryAfterMs);
            await pilot.close().catch(() => {});
          } else {
            await this.failPilotLeaseRetry(pilot, binding, error);
          }
          return;
        }
        if (!activated && !(error instanceof CodexPilotLeaseBusy))
          await pilot.failOpen(binding, error).catch(() => {});
        if (!activated && !pilot.closed) {
          pilot.markParkFailure(
            error instanceof CodexPilotLeaseBusy
              ? error.retryAfterMs
              : undefined,
          );
          await pilot.close().catch(() => {});
        }
        this.onLog(`[owned-codex] delivery poll failed: ${String(error)}`);
      });
      void this.workChain.then(() => {
        if (
          !this.stopped &&
          this.pilotPolls.get(conversationId) === poll &&
          poll.timerToken === token &&
          !poll.timer
        )
          this.schedulePilotPoll(
            pilot,
            binding,
            request,
            pilot.deliveryRetryDelayMs(),
          );
      });
    }, delay);
    poll.timer.unref();
  }
}


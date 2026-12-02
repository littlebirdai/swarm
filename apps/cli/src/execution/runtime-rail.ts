import { WatchAdoptFeed } from "./watch-adopt-feed.js";
import * as path from "node:path";
import { STEER_BATON_CAPABILITY } from "@codecast/edge-contract";
import { randomUUID } from "node:crypto";
import {
  OWNED_RUNTIMES,
  type OwnedAgent,
  type ReadyBinding,
} from "@codecast/agent-clients/executionBinding";
import {
  ConvexExecutionControlPlane,
  executionWorkHandshake,
} from "./convexControlPlane.js";
import { CrashLoopHoldCoordinator } from "./crash-loop-hold-coordinator.js";
import { isOwnedBinding, RuntimeDriverRegistry } from "./driver.js";
import {
  FileExecutionOperationJournal,
  type ExecutionOperationJournal,
} from "./local-journal.js";
import type { EnsureBindingRequest } from "./types.js";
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
  DeferredExecutionWakes,
  proveStoppedRuntime,
  prepareFencedText,
  processExecutionItems,
  readyWorkBindings,
  retireOwnedWorktrees,
  stopOwnedMoveSource,
} from "./fenced-handoff.js";
import { defaultConfigDir } from "../config/configDir.js";
import type { FencedStartGate } from "./fenced-start-gate.js";
import type {
  DaemonExecutionRuntimeOptions,
  PilotPoll,
} from "./runtime-rail-options.js";
export type { DaemonExecutionRuntimeOptions } from "./runtime-rail-options.js";
import {
  parseExecutionFeed,
  parseWork,
  type ExecutionWorkItem,
} from "./work-feed-parser.js";
const maxPilotLeaseRetries = 8;
const maxPilotLeaseRetryDelayMs = 30_000;
export class DaemonExecutionRuntime {
  readonly daemonBootId: string;
  readonly controlPlane: ConvexExecutionControlPlane;
  readonly coordinator: CrashLoopHoldCoordinator;
  readonly drivers: RuntimeDriverRegistry;
  private readonly ownerDeviceId: string;
  readonly ownedPilot?: CodexOwnedPilot;
  private readonly resolveImage?: DaemonExecutionRuntimeOptions["resolveImage"];
  private readonly resolveFile?: DaemonExecutionRuntimeOptions["resolveFile"];
  private readonly onLog: (message: string) => void;
  private readonly startGate?: FencedStartGate;
  private unsubscribe?: () => void;
  private readonly adoptions: WatchAdoptFeed;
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
  private readonly deferredWakes = new DeferredExecutionWakes(
    () => this.stopped,
    (item) => {
      const next = this.workChain.then(() => this.processItems([item]));
      this.workChain = next.catch((error) => this.onLog(String(error)));
    },
  );
  private readonly pilotPolls = new Map<string, PilotPoll>();

  constructor(options: DaemonExecutionRuntimeOptions) {
    this.daemonBootId = options.daemonBootId ?? randomUUID();
    this.ownerDeviceId = options.ownerDeviceId;
    this.ownedPilot = options.ownedPilot;
    this.resolveImage = options.resolveImage;
    this.resolveFile = options.resolveFile;
    this.onLog = options.onLog ?? (() => {});
    this.startGate = options.startGate;
    this.controlPlane = new ConvexExecutionControlPlane(options.transport);
    this.adoptions = new WatchAdoptFeed({
      transport: options.transport,
      ownerDeviceId: this.ownerDeviceId,
      daemonBootId: this.daemonBootId,
      launchOwned: (request) => this.coordinator.ensureBinding(request),
      closeUnclaimed: (id, epoch) =>
        this.ownedPilot?.children.closeUnclaimed(id, epoch),
      log: this.onLog,
    });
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
    this.coordinator = new CrashLoopHoldCoordinator({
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

  private refreshWorkFeed(): void {
    if (this.stopped) return;
    this.unsubscribe?.();
    const handshake = executionWorkHandshake(
      this.ownerDeviceId,
      this.daemonBootId,
    );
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
      onAccept: () => {
        this.refreshWorkFeed();
        this.adoptions.start();
      },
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
        await this.controlPlane.listExecutionWork(
          executionWorkHandshake(this.ownerDeviceId, this.daemonBootId),
        ),
      );
      boot.startWorkFeed();
      if (this.stopped) return;
      this.childSweep = setInterval(() => {
        this.workChain = this.workChain
          .then(() =>
            this.stopped
              ? undefined
              : this.ownedPilot?.children.retain(
                  this.adoptions.retain(this.activeChildren),
                ),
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

  parkOwnedConversation(id: string) {
    const pilot = this.ownedPilot?.children.activeForConversation(id);
    if (!pilot) return;
    const poll = this.pilotPolls.get(id);
    return poll?.awaitingSuccessor
      ? Promise.resolve(false)
      : pilot.parkIfIdle();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.startGate?.close();
    this.bootRegistration?.stop();
    this.ownedPilot?.markStopped();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    await this.adoptions.close();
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
    this.ownedPilot?.registry.forgetConversation(conversationId);
    this.coordinator.clearStartHold(conversationId);
  }

  interruptConversation(id: string, req: OwnedInterruptRequest) {
    return (
      this.ownedPilot?.children.interrupt(id, req) ?? Promise.resolve(null)
    );
  }

  private async applyWorkFeed(value: unknown): Promise<void> {
    if (this.stopped) return;
    const { work, pendingWorktreeRetirements } = parseExecutionFeed(value);
    void this.ownedPilot
      ?.checkVersions()
      .catch((error) => this.onLog(String(error)));
    const next = this.workChain.then(async () => {
      await this.syncWork(work);
      if (this.stopped) return;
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

  private async syncWork(work: ExecutionWorkItem[]) {
    await this.reconcileWork(work).catch((error) => this.onLog(String(error)));
    await this.processItems(work);
  }

  private async reconcileWork(work: ExecutionWorkItem[]): Promise<void> {
    this.activeChildren = activeChildKeys(work);
    const present = new Set(work.map((item) => item.conversationId));
    const retained = this.adoptions.retain(this.activeChildren, present);
    for (const id of [...this.pilotPolls.keys()])
      if (!present.has(id)) this.stopPilotPoll(id);
    for (const id of [...this.deferredWakes.keys()])
      if (!present.has(id)) this.deferredWakes.cancel(id);
    this.startGate?.retain(present);
    this.coordinator.retainStartHolds(present);
    await this.ownedPilot?.children.retain(retained, present);
  }

  private clearAllTimers(): void {
    clearInterval(this.childSweep);
    clearTimeout(this.retirementRetry);
    for (const id of [...this.pilotPolls.keys()]) this.stopPilotPoll(id);
    for (const id of [...this.deferredWakes.keys()])
      this.deferredWakes.cancel(id);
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
        this.startGate?.release(item.conversationId);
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
    this.coordinator.admitFromServer(item.conversationId);
    this.ownedPilot?.registry.pruneOlderEpochs(
      item.conversationId,
      item.currentEpoch,
    );
    const proof = item.bindings.find(
      ({ disposal }) => disposal === "needs-proof",
    );
    if (proof) {
      const confirmed = await proveStoppedRuntime({
        work: proof,
        pilot: this.ownedPilot,
        controlPlane: this.controlPlane,
        edge: this.bootOptions.ownedEdge,
      });
      if (!confirmed) this.deferredWakes.schedule(item, Date.now() + 1_000);
      return;
    }
    if (item.moveSource) {
      this.stopPilotPoll(item.conversationId);
      await stopOwnedMoveSource(
        item,
        this.ownedPilot,
        this.bootOptions.ownedEdge,
        this.daemonBootId,
      );
      return;
    }
    const deferred = this.deferredWakes.get(item.conversationId);
    if (deferred && deferred.item.currentEpoch < item.currentEpoch) {
      this.deferredWakes.cancel(item.conversationId);
    }
    if (
      this.ownedPilot?.children.hasOlderChild(
        item.conversationId,
        item.currentEpoch,
      )
    ) {
      this.deferredWakes.schedule(item, Date.now() + 1_000);
      return;
    }
    if (item.startPriority === "background" && this.startGate) {
      const gate = await this.startGate.admit(item.conversationId);
      if (this.stopped || gate.kind === "cancelled") return;
      if (gate.kind === "hold") {
        this.deferredWakes.schedule(item, gate.notBeforeMs);
        return;
      }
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
      this.deferredWakes.schedule(item, Date.now() + 1_000);
      return;
    }
    const successorFromIntent = item.pendingIntent
      ? await this.coordinator.ensureBinding(item.pendingIntent.request)
      : undefined;
    if (this.stopped) return;

    const ready = await readyWorkBindings({
      item,
      coordinator: this.coordinator,
      bootId: this.daemonBootId,
      stoppedPredecessor: handoff?.binding,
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
    if (current?.state === "ready" && current.binding.epoch > 1)
      await this.journal.pruneSteerRuns(
        item.conversationId,
        current.binding.epoch,
      );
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
        this.ownedPilot?.registry.forgetConversation(item.conversationId);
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
      this.deferredWakes.schedule(item, wake.notBeforeMs);
    }
    const pilot = wake?.kind === "wake" ? wake.pilot : undefined;
    if (current?.state === "ready" && pilot?.owns(current.binding)) {
      const { conversationId } = current.binding;
      this.deferredWakes.cancel(conversationId);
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
      this.ownedPilot?.registry.pruneOlderEpochs(
        item.conversationId,
        successor.binding.epoch,
      );
      const staleDeferred = this.deferredWakes.get(item.conversationId);
      if (
        staleDeferred &&
        staleDeferred.item.currentEpoch < successor.binding.epoch
      ) {
        this.deferredWakes.cancel(item.conversationId);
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

  private clearPilotPollTimer(poll: PilotPoll): void {
    clearTimeout(poll.timer);
    poll.timer = undefined;
    poll.timerToken += 1;
  }

  private stopPilotPoll(conversationId: string): void {
    const poll = this.pilotPolls.get(conversationId);
    if (poll) this.clearPilotPollTimer(poll);
    this.pilotPolls.delete(conversationId);
    this.deferredWakes.cancel(conversationId);
  }

  private schedulePilotLeaseRetry(
    poll: PilotPoll,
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
            await this.controlPlane.listExecutionWork(
              executionWorkHandshake(this.ownerDeviceId, this.daemonBootId),
            ),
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

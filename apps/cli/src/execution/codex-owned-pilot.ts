import type { OwnedWorktreeInfo } from "./driver.js";
import type { OwnedAccount } from "./provider-env.js";
import {
  type OwnedAgent,
  type ReadyBinding,
} from "@codecast/agent-clients/executionBinding";
import type { SteerJournal } from "@codecast/delivery";
import type { ClaimGrant } from "@codecast/edge-client";
import type { startRelayLiveness } from "@codecast/edge-client/relay-liveness";
import {
  EDGE_PROTOCOL_VERSION as v,
  type EdgeParseResult,
} from "@codecast/edge-contract";
import type {
  ProviderAdapterClient,
  ProviderOwnedSession,
} from "@codecast/provider-adapter";
import type {
  DeliveryReceiptJournal,
  ResumeSpec,
  StartSpec,
} from "@codecast/provider-contract";
import { CodexPilotDisplay } from "./codex-pilot-display.js";
import {
  buildSessionStartedEvent,
  ownedProfiles,
  reportOwnedOpenFailure,
  resumeOwnedProvider,
  reportOwnedStartError,
  startOwnedRelayContact,
  type PilotOptions,
} from "./codex-pilot-settings.js";
import {
  OwnedProfileSet,
  ownedOnlyDriver,
  profileOwns,
  type OwnedRuntimeProfile,
  type RuntimeDriver,
} from "./driver.js";
import {
  CodexPilotApprovalHookRefusal,
  CodexPilotDelivery,
  CodexPilotLeaseLost,
  deliveryFence,
  readEdge,
} from "./codex-pilot-delivery.js";
import { CodexPilotEvents } from "./codex-pilot-events.js";
import { CodexPilotPromptCards } from "./codex-pilot-prompt-cards.js";
import {
  PilotErrorClearer,
  claimOwnedPilotRun,
  closeOwnedPilotSession,
  closePilots,
  createOwnedPilotDriver,
  postOwnedEdgeResponse,
  proveStopOrRelease,
  OwnedPilotLeaseRenewal,
  reportPilotFailure,
  startOwnedPilotSession,
  writeOwnedPilotEvents,
  watchStuckOwnedProcess,
} from "./codex-pilot-cleanup.js";
import {
  CodexOwnedChildren,
  ParkedPilotRegistry,
  type ParkRecord,
  type OwnedInterruptRequest,
} from "./codex-owned-children.js";
import type { ExecutionCoordinator } from "./coordinator.js";
import type {
  EnsureBindingRequest,
  RuntimeStartRequest,
  RuntimeStartResult,
} from "./types.js";

export class CodexPilotLeaseBusy extends Error {
  constructor(readonly retryAfterMs: number) {
    super("The owned pilot could not claim the run: busy");
  }
}

export function createCodexOwnedPilot(
  options: PilotOptions,
): CodexOwnedPilot | undefined {
  if (!options.bearer) {
    options.log("[owned-codex] pilot requires daemon auth");
    return;
  }
  return new CodexOwnedPilot(undefined, options);
}

export class CodexOwnedPilot {
  private readonly display = new CodexPilotDisplay();
  private readonly promptCards = new CodexPilotPromptCards(() => this.profile);
  private readonly delivery = new CodexPilotDelivery(
    (operation, body, signal) =>
      postOwnedEdgeResponse(
        this.options.siteUrl,
        this.options.bearer,
        operation,
        body,
        signal,
      ),
    (message) => this.options.log(message),
    (binding, delivery) => this.profile?.beforeSteer(binding, delivery),
  );
  private deliveryReady = false;
  private adapter?: ProviderAdapterClient;
  private readonly approval: { hook?: { command: string; close(): void } } = {};
  private launch?: ReadyBinding["launch"];
  private session?: ProviderOwnedSession;
  private opening?: Promise<ProviderOwnedSession>;
  private provisionalWorktree?: OwnedWorktreeInfo;
  private eventWriter?: Promise<void>;
  private readonly events = new CodexPilotEvents(
    this.edge.bind(this),
    (message) => this.options.log(message),
  );
  private claim?: ClaimGrant;
  private claiming?: Promise<ClaimGrant>;
  private stopping = false;
  private stopped = false;
  private leases = new OwnedPilotLeaseRenewal();
  private stuckTimer?: ReturnType<typeof setTimeout>;
  private stuckMessage?: string;
  private shutDown = false;
  private onConfirmedStop?: (token: string | undefined) => Promise<void>;
  private resumeGeneration = 0;
  private restartGeneration = 0;
  private gracefulRestart = false;
  private deliverySequence = 0;
  private parkFailure?: { retryAfterMs?: number };
  private singleClaimOnly = false;
  private activation?: Promise<void>;
  private closing?: Promise<void>;
  private readonly errorClearer: PilotErrorClearer;
  private reportedOpenError?: string;
  private streamProgress = 0;
  private controller = new AbortController();
  private relay?: ReturnType<typeof startRelayLiveness>;
  private leaseDeadline = 0;
  private sourceMove?: { moveId: string; binding: ReadyBinding };
  private draining?: Promise<boolean>;
  promptListener?: () => void;
  readonly children: CodexOwnedChildren;
  readonly profiles: OwnedProfileSet;

  constructor(
    readonly conversationId: string | undefined,
    private readonly options: PilotOptions,
    readonly epoch = 1,
    private readonly onClose?: (pilot: CodexOwnedPilot) => void,
    private readonly registry = new ParkedPilotRegistry(),
    private readonly isCurrent: () => boolean = () => true,
    private readonly profile?: OwnedRuntimeProfile,
  ) {
    const owned = profile
      ? { immediate: [], gated: async () => [] }
      : ownedProfiles(options);
    this.profiles = new OwnedProfileSet(
      owned.immediate,
      owned.gated,
      options.log,
    );
    this.errorClearer = new PilotErrorClearer(this.options.display, (message) =>
      this.options.log(message),
    );
    this.children = new CodexOwnedChildren(
      this.registry,
      () => this.stopped,
      (conversationId, epoch, profile, onChildClose, isChildCurrent) => {
        const child = new CodexOwnedPilot(
          conversationId,
          this.options,
          epoch,
          onChildClose,
          this.registry,
          isChildCurrent,
          profile,
        );
        child.useReceiptJournal(
          this.delivery.receiptJournal,
          this.delivery.steerJournal,
        );
        child.promptListener = () => this.promptListener?.();
        return child;
      },
    );
  }

  get singleClaimAttempt(): boolean {
    return this.singleClaimOnly;
  }
  markStopped(): void {
    this.profiles.stop();
    this.stopped = true;
  }
  markParkFailure(retryAfterMs?: number): void {
    this.parkFailure = { retryAfterMs };
  }
  forgetConversation(conversationId: string): void {
    this.registry.forgetConversation(conversationId);
  }
  pruneParkedEpochs(conversationId: string, currentEpoch: number): void {
    this.registry.pruneOlderEpochs(conversationId, currentEpoch);
  }
  parkedRecord(conversationId: string, epoch: number): ParkRecord | undefined {
    return this.registry.get(conversationId, epoch);
  }
  parkedCount(): number {
    return this.registry.size;
  }
  selects(conversationId: string, epoch = 1): boolean {
    return conversationId === this.conversationId && epoch === this.epoch;
  }
  get closed(): boolean {
    return this.stopping;
  }
  get claimed(): boolean {
    return this.claim !== undefined;
  }

  promptState() {
    if (this.stopping || !this.claim || !this.session) return;
    return { claim: this.claim, session: this.session };
  }
  edgeOptions() {
    const { siteUrl, bearer, log } = this.options;
    return bearer ? { siteUrl, bearer, log } : undefined;
  }

  get parkState() {
    return {
      parkFailure: this.parkFailure,
      resumeGeneration: this.resumeGeneration,
      deliverySequence: this.deliverySequence,
    };
  }

  ownsThread(threadId: string): boolean {
    return (
      this.session?.getCheckpoint() === threadId ||
      this.children.ownsThread(threadId)
    );
  }

  ownedAgents(): OwnedAgent[] {
    return this.profiles.ownedAgents();
  }

  gateState(agent: OwnedAgent) {
    return this.profiles.gateState(agent);
  }

  checkVersions(): Promise<void> {
    return this.profiles.checkVersions();
  }

  pilotFor(request: EnsureBindingRequest): CodexOwnedPilot | undefined {
    const { conversationId, epoch } = request.target;
    const existing = this.children.get(conversationId, epoch);
    if (existing) return existing;
    if (
      [...this.children.values()].some(
        (child) => child.conversationId === conversationId,
      )
    )
      return;
    const profile = this.stopped ? undefined : this.profiles.select(request);
    if (!profile) return;
    return this.children.acquire(conversationId, epoch, profile);
  }

  get restartGen(): number {
    return this.restartGeneration;
  }

  markGracefulRestart(): void {
    this.gracefulRestart = true;
  }

  async resumePilotFor(
    request: EnsureBindingRequest,
    generation = 0,
    deliverySequence = 0,
    restartGeneration = 0,
  ) {
    if (this.stopped || !this.profiles.select(request))
      return { kind: "parked" as const };
    const { conversationId, epoch } = request.target;
    const resolved = await this.children.resolveResume(
      conversationId,
      epoch,
      generation,
      deliverySequence,
      restartGeneration,
    );
    if (resolved.kind === "parked" || resolved.kind === "defer")
      return resolved;
    const pilot =
      resolved.kind === "reuse" ? resolved.pilot : this.pilotFor(request);
    if (!pilot) return { kind: "parked" as const };
    if (resolved.kind === "spawn")
      pilot.singleClaimOnly = resolved.singleClaimAttempt;
    else if (generation > pilot.resumeGeneration) pilot.singleClaimOnly = false;
    pilot.resumeGeneration = Math.max(pilot.resumeGeneration, generation);
    pilot.restartGeneration = Math.max(
      pilot.restartGeneration,
      restartGeneration,
    );
    pilot.deliverySequence = Math.max(pilot.deliverySequence, deliverySequence);
    return {
      kind: "wake" as const,
      pilot,
      singleClaimAttempt: pilot.singleClaimOnly,
    };
  }

  private pilotOwning(binding: ReadyBinding): CodexOwnedPilot | undefined {
    const child = this.children.get(binding.conversationId, binding.epoch);
    return child?.owns(binding) ? child : undefined;
  }

  async stopSourceForMove(
    binding: ReadyBinding,
    moveId: string,
  ): Promise<void> {
    const pilot = this.pilotOwning(binding);
    if (!pilot) return;
    pilot.sourceMove = { moveId, binding };
    await pilot.close();
  }

  interruptTarget() {
    return {
      session: this.session,
      claim: this.claim,
      stopping: this.stopping,
      currentTurn: this.delivery.currentTurn(),
      signal: this.controller.signal,
    };
  }

  interruptConversation(id: string, request: OwnedInterruptRequest) {
    return this.children.interrupt(id, request);
  }

  getProcessId(): number | undefined {
    return this.session?.getProcessId?.();
  }
  getProcessIds(): number[] {
    const pid = this.session?.getProcessId?.();
    const children = this.children.processIds();
    return pid === undefined ? children : [pid, ...children];
  }
  owns(binding: ReadyBinding): boolean {
    return (
      this.selects(binding.conversationId, binding.epoch) &&
      this.profile !== undefined &&
      profileOwns(this.profile, binding)
    );
  }

  private get runtime(): OwnedRuntimeProfile {
    if (!this.profile) throw new Error("Owned pilot has no runtime profile");
    return this.profile;
  }
  useReceiptJournal(
    journal: DeliveryReceiptJournal | undefined,
    steerJournal: SteerJournal | undefined,
  ): void {
    this.delivery.receiptJournal =
      journal && this.profile?.receiptJournal
        ? this.profile.receiptJournal(journal, this.epoch)
        : journal;
    this.delivery.steerJournal = steerJournal;
  }
  driver(
    agent: OwnedAgent,
    legacy: RuntimeDriver = ownedOnlyDriver(agent),
  ): RuntimeDriver {
    return createOwnedPilotDriver(legacy, agent, {
      select: (request) => this.profiles.select(request),
      stopped: () => this.stopped,
      start: (request, profile) => {
        const { conversationId, epoch } = request.target;
        return this.children
          .acquire(conversationId, epoch, profile)
          .start(request);
      },
      stop: (binding) => this.pilotOwning(binding)?.close(),
    });
  }

  private open(
    spec: StartSpec | ResumeSpec,
    env?: Readonly<Record<string, string | undefined>>,
    account?: OwnedAccount,
  ): Promise<ProviderOwnedSession> {
    const open = import("./owned-provider.js").then(
      ({ openOwnedPilotProvider }) =>
        openOwnedPilotProvider({
          spec,
          env,
          account,
          runtime: this.runtime,
          sync: this.options.display.syncService,
          promptCards: this.promptCards,
          approval: this.approval,
          checkpoint: () => this.session?.getCheckpoint(),
          token: () => this.claim?.fencing_token,
          retain: (frame) => this.display.retain(frame),
          receiptJournal: this.delivery.receiptJournal,
          signal: this.controller.signal,
        }),
    );
    return (this.opening = open.then(({ adapter, session, launch }) => {
      this.launch = launch;
      this.adapter = adapter;
      this.session = session;
      return session;
    }));
  }
  private async start(
    request: RuntimeStartRequest,
  ): Promise<RuntimeStartResult> {
    const started = await startOwnedPilotSession(
      this.runtime,
      request,
      (spec, account) => this.open(spec, undefined, account),
      () => this.close(),
      this.options,
    );
    if (started.session) this.session = started.session;
    this.provisionalWorktree = started.worktree;
    if (started.result.state === "started" && this.launch)
      started.result.handle.launch = this.launch;
    return started.result;
  }
  private resetUnclaimed(): void {
    if (this.stopping) return;
    this.claiming = undefined;
    this.controller = new AbortController();
    this.leases = new OwnedPilotLeaseRenewal();
    this.activation = undefined;
  }

  activate(
    binding: ReadyBinding,
    request: EnsureBindingRequest,
  ): Promise<void> {
    if (this.stopping || !this.owns(binding)) return Promise.resolve();
    return (this.activation ??= this.claimAndRead(binding, request).catch(
      async (error) => {
        if (this.claim || this.stopping) {
          if (!this.stopping) {
            this.markParkFailure(
              error instanceof CodexPilotLeaseBusy
                ? error.retryAfterMs
                : undefined,
            );
          }
          await this.close();
        } else {
          await this.cleanup();
          this.resetUnclaimed();
        }
        throw error;
      },
    ));
  }

  private edge<T>(
    operation: string,
    request: object,
    parse: (input: unknown) => EdgeParseResult<T>,
    signal: AbortSignal = this.controller.signal,
  ): Promise<T> {
    const { siteUrl, bearer } = this.options;
    return readEdge(
      (op, body, cancel) =>
        postOwnedEdgeResponse(siteUrl, bearer, op, body, cancel),
      signal,
      operation,
      request,
      parse,
    );
  }

  private async claimAndRead(
    binding: ReadyBinding,
    request: EnsureBindingRequest,
  ): Promise<void> {
    const previousClaim = this.claim;
    const started = performance.now();
    this.claiming ??= claimOwnedPilotRun(
      binding,
      (op, req, parse) => this.edge(op, req, parse),
      (retryAfterMs) => new CodexPilotLeaseBusy(retryAfterMs),
    ).then((claim) => {
      this.claim = claim;
      this.leaseDeadline = started + claim.lease_ms;
      return claim;
    });
    const claim = await this.claiming;
    this.controller.signal.throwIfAborted();
    if (claim.session !== binding.conversationId || claim.run !== binding.epoch)
      throw new Error("Owned Codex lease does not match the binding");
    if (!previousClaim) this.scheduleRenewal(claim, claim.lease_ms);
    const previous = claim.last_event_seq ?? 0;
    const session = await resumeOwnedProvider({
      runtime: this.runtime,
      binding,
      request,
      claim,
      previous,
      provisionalWorktree: this.provisionalWorktree,
      provisionalSession: this.session,
      adapter: this.adapter,
      display: this.options.display,
      log: this.options.log,
      delivery: this.delivery,
      signal: this.controller.signal,
      open: (spec, env, account) => this.open(spec, env, account),
    });
    this.provisionalWorktree = undefined;
    if (!session) {
      this.activation = undefined;
      return;
    }
    this.session = session;
    this.events.prepare(claim);
    if (previous === 0)
      await this.events.appendEvent(
        claim,
        buildSessionStartedEvent(claim, binding, this.runtime.provider.agent),
      );
    await this.events.startWatching();
    if (previous > 0 && this.options.bearer && session.getPendingPrompts)
      await this.promptCards.recover(
        claim.session,
        this.options.bearer,
        this.options.display.syncService,
        session.getPendingPrompts,
        this.controller.signal,
      );
    this.controller.signal.throwIfAborted();
    this.promptListener?.();
    const clearError = this.reportedOpenError;
    await this.errorClearer.clear(
      claim.session,
      this.controller.signal,
      () => !this.stopping && this.isCurrent(),
      clearError,
    );
    if (this.reportedOpenError === clearError)
      this.reportedOpenError = undefined;
    this.controller.signal.throwIfAborted();
    this.eventWriter = writeOwnedPilotEvents({
      claim,
      session,
      binding,
      model: request.configuration.model,
      signal: this.controller.signal,
      options: this.options,
      events: this.events,
      delivery: this.delivery,
      promptCards: this.promptCards,
      display: this.display,
      profile: this.runtime,
      publishDelta: () => this.relay?.publishDelta,
      onProgress: () => (this.streamProgress += 1),
      onPromptChange: () => this.promptListener?.(),
    }).catch((error) => {
      this.options.log(`[owned-codex] event writer stopped: ${String(error)}`);
    });
    void this.eventWriter.then(() => this.close()).catch(() => {});
    this.deliveryReady = true;
    this.registry.clear(claim.session, claim.run);
    startOwnedRelayContact(
      this.options,
      this.runtime.provider,
      this.runtime.isolation,
      claim,
      binding,
      this.controller.signal,
      () => this.leaseDeadline,
      (relay) => (this.relay = relay),
    );
  }

  deliveryRetryDelayMs(): number | undefined {
    return this.delivery.retryDelayMs();
  }

  async drain(
    binding: ReadyBinding,
    coordinator: ExecutionCoordinator,
    prepareText: (text: string) => Promise<string>,
    sendNew: boolean,
  ): Promise<boolean> {
    const { session, claim } = this;
    if (
      !this.deliveryReady ||
      this.stopping ||
      this.sourceMove ||
      !session ||
      !claim ||
      !this.owns(binding)
    )
      return false;
    try {
      this.draining = this.delivery.drain(
        binding,
        coordinator,
        session,
        claim,
        prepareText,
        this.controller.signal,
        sendNew,
      );
      return await this.draining;
    } catch (error) {
      if (error instanceof CodexPilotApprovalHookRefusal) {
        const { publishForeignHookStop } = await import("./owned-provider.js");
        await publishForeignHookStop(
          this.options.display.syncService,
          binding,
          error.message,
          claim.fencing_token,
        );
        this.markStopped();
        await this.close();
        return false;
      }
      if (error instanceof CodexPilotLeaseLost) await this.close();
      throw error;
    }
  }

  private scheduleRenewal(claim: ClaimGrant, duration: number): void {
    this.leases.schedule({
      claim,
      duration,
      stopping: () => this.stopping,
      log: this.options.log,
      snapshot: () => ({
        session:
          this.deliveryReady && !this.stopping ? this.session : undefined,
        streamProgress: this.streamProgress,
        display: this.options.display,
        currentProgress: () => this.streamProgress,
        edge: (op, req, parse, sig) => this.edge(op, req, parse, sig),
      }),
      renewed: (deadline) => {
        this.leaseDeadline = deadline;
        this.relay?.update([{ ...deliveryFence(claim), deadline }]);
      },
      failed: (error) => {
        this.options.log(
          `[owned-codex] lease renewal failed: ${String(error)}`,
        );
        if (!this.deliveryReady && !this.stopping) this.markParkFailure();
        void this.close().catch(() => {});
      },
    });
  }

  async failResume(
    binding: ReadyBinding,
    message: string,
    retryAfterMs?: number,
    onReport?: () => void,
  ): Promise<void> {
    this.markParkFailure(retryAfterMs);
    onReport?.();
    const { display, log } = this.options;
    await reportPilotFailure(display, log, binding, message);
    await this.close();
  }

  async failOpen(binding: ReadyBinding, error: unknown): Promise<void> {
    const { display, log } = this.options;
    this.reportedOpenError = await reportOwnedOpenFailure(
      display,
      log,
      binding,
      error,
    );
  }

  reportStartError(id: string, epoch: number, error: unknown): Promise<void> {
    const { display, log } = this.options;
    return reportOwnedStartError(display, log, id, epoch, error);
  }

  successorFencingToken(): string | undefined {
    return this.claim?.fencing_token;
  }

  closeForSuccessor(
    publish: (token: string | undefined) => Promise<void>,
  ): Promise<void> {
    this.onConfirmedStop = publish;
    return this.close();
  }

  close(): Promise<void> {
    if (
      this.stuckMessage &&
      this.session?.processGone &&
      !this.session.processGone()
    )
      return Promise.reject(
        new Error("Owned session cleanup could not be confirmed"),
      );
    this.stopping = true;
    return this.cleanup();
  }

  private cleanup(): Promise<void> {
    return (this.closing ??= this.closeOwned().then(
      () => {
        if (this.stopping) this.onClose?.(this);
        else this.closing = undefined;
      },
      (error) => {
        this.closing = undefined;
        throw error;
      },
    ));
  }

  async closeAll(): Promise<void> {
    this.markStopped();
    const children = [this, ...this.children.values()];
    for (const child of children) {
      child.shutDown = true;
      child.leases.stop();
    }
    await closePilots(children);
    this.registry.clearAll();
  }
  private async closeOwned(): Promise<void> {
    if (this.sourceMove || this.gracefulRestart) {
      this.deliveryReady = false;
      await this.draining?.catch(() => {});
    }
    if (!this.gracefulRestart) this.controller.abort();
    this.promptListener?.();
    clearTimeout(this.stuckTimer);
    this.errorClearer.cancel();
    await this.claiming?.catch(() => {});
    const session =
      (await this.opening?.catch(() => undefined)) ?? this.session;
    this.opening = undefined;
    const claim = this.claim;
    const { disposed, stopped } = await closeOwnedPilotSession({
      log: this.options.log,
      session,
      adapter: this.adapter,
      eventWriter: this.eventWriter,
      events: this.events,
      conversationId: this.conversationId,
      epoch: this.epoch,
      shutdown: this.shutDown,
      onConfirmed:
        this.onConfirmedStop &&
        (() => this.onConfirmedStop!(claim?.fencing_token)),
      promptCards: this.promptCards,
      syncService: this.options.display.syncService,
      delivery: this.delivery,
      onEventsDrained: () => this.controller.abort(),
      releaseLease: claim
        ? () =>
            proveStopOrRelease({
              claim,
              move: this.sourceMove,
              edge: (op, req, parse, signal) =>
                this.edge(op, req, parse, signal),
              markMoved: () =>
                this.conversationId &&
                this.registry.markMoved(this.conversationId, this.epoch),
              leaseDeadline: () => this.leaseDeadline,
              log: this.options.log,
            })
        : undefined,
    });
    if (disposed) {
      this.adapter = undefined;
      this.approval.hook?.close();
      this.approval.hook = undefined;
    }
    if (!stopped) {
      this.session = session;
      this.stopping = true;
      if (this.shutDown) {
        this.leases.stop();
      } else if (
        this.conversationId &&
        this.epoch !== undefined &&
        session?.processGone
      ) {
        this.stuckMessage = await watchStuckOwnedProcess({
          conversationId: this.conversationId,
          epoch: this.epoch,
          agent: this.runtime.agent,
          session,
          display: this.options.display,
          log: this.options.log,
          stopped: () => this.shutDown,
          settle: () => this.close(),
          setTimer: (timer) => {
            this.stuckTimer = timer;
          },
        });
      }
      throw new Error("Owned session cleanup could not be confirmed");
    }
    this.leases.stop();
    if (this.stuckMessage && this.conversationId && this.epoch !== undefined) {
      await this.errorClearer.clear(
        this.conversationId,
        AbortSignal.timeout(10_000),
        () => true,
        this.stuckMessage,
      );
      this.stuckMessage = undefined;
    }
    this.session = undefined;
    this.adapter = undefined;
  }
}

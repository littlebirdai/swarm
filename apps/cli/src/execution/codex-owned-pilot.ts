import {
  OWNED_AGENTS,
  OWNED_RUNTIMES,
  type OwnedAgent,
  type ReadyBinding,
} from "@codecast/agent-clients/executionBinding";
import type { ClaimGrant } from "@codecast/edge-client";
import type { startRelayLiveness } from "@codecast/edge-client/relay-liveness";
import {
  EDGE_PROTOCOL_VERSION as v,
  parseMoveSourceStoppedResponse,
  parseReleaseResponse,
  parseRenewResponse,
  type CanonicalEvent,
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
  codexOwnedProfile,
  startOwnedRelayContact,
  type PilotOptions,
} from "./codex-pilot-settings.js";
import { claudeOwnedProfile } from "./claude-owned-profile.js";
import {
  ownedFailureCode,
  ownedLabel,
  ownedOnlyDriver,
  profileHandles,
  profileOwns,
  type OwnedRuntimeProfile,
} from "./owned-runtime-profile.js";
import {
  CodexPilotDelivery,
  CodexPilotLeaseLost,
  deliveryFence,
  readEdge,
} from "./codex-pilot-delivery.js";
import { CodexPilotEvents } from "./codex-pilot-events.js";
import { CodexPilotPromptCards } from "./codex-pilot-prompt-cards.js";
import {
  ParkedPilotRegistry,
  PilotErrorClearer,
  checkPilotRenewalLiveness,
  claimOwnedPilotRun,
  closeOwnedPilotSession,
  closePilots,
  createOwnedPilotDriver,
  openOwnedProvider,
  postOwnedEdgeResponse,
  reportPilotFailure,
  startOwnedPilotSession,
  writeOwnedPilotEvents,
  type ParkRecord,
} from "./codex-pilot-cleanup.js";
import { CodexOwnedChildren } from "./codex-owned-children.js";
import type { ExecutionCoordinator } from "./coordinator.js";
import type { RuntimeDriver } from "./driver.js";
import type {
  EnsureBindingRequest,
  RuntimeStartRequest,
  RuntimeStartResult,
} from "./types.js";

const maxConsecutiveLivenessMisses = 3;

export class CodexPilotLeaseBusy extends Error {
  constructor(readonly retryAfterMs: number) {
    super("Owned Codex pilot could not claim the run: busy");
  }
}

export function ownsCodexCheckpoint(handle: string): boolean {
  return handle.startsWith(OWNED_RUNTIMES.codex.checkpointPrefix);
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
  private readonly promptCards = new CodexPilotPromptCards();
  private readonly delivery = new CodexPilotDelivery(
    this.edgeResponse.bind(this),
    (message) => this.options.log(message),
  );
  private deliveryReady = false;
  private adapter?: ProviderAdapterClient;
  private session?: ProviderOwnedSession;
  private opening?: Promise<ProviderOwnedSession>;
  private eventWriter?: Promise<void>;
  private readonly events = new CodexPilotEvents(
    this.edge.bind(this),
    (message) => this.options.log(message),
  );
  private claim?: ClaimGrant;
  private claiming?: Promise<ClaimGrant>;
  private stopping = false;
  private stopped = false;
  private resumeGeneration = 0;
  private deliverySequence = 0;
  private parkFailure?: { retryAfterMs?: number };
  private singleClaimOnly = false;
  private activation?: Promise<void>;
  private closing?: Promise<void>;
  private renewal?: ReturnType<typeof setTimeout>;
  private renewalTask?: Promise<void>;
  private readonly errorClearer: PilotErrorClearer;
  private streamProgress = 0;
  private progressAtRenewal = 0;
  private consecutiveLivenessMisses = 0;
  private controller = new AbortController();
  private relay?: ReturnType<typeof startRelayLiveness>;
  private leaseDeadline = 0;
  private sourceMove?: { moveId: string; binding: ReadyBinding };
  private draining?: Promise<boolean>;
  readonly children: CodexOwnedChildren;
  private readonly profiles: readonly OwnedRuntimeProfile[];

  constructor(
    readonly conversationId: string | undefined,
    private readonly options: PilotOptions,
    private readonly epoch = 1,
    private readonly onClose?: (pilot: CodexOwnedPilot) => void,
    private readonly registry = new ParkedPilotRegistry(),
    private readonly isCurrent: () => boolean = () => true,
    private readonly profile?: OwnedRuntimeProfile,
  ) {
    this.profiles = profile
      ? [profile]
      : [
          codexOwnedProfile(options),
          ...(options.claude ? [claudeOwnedProfile(options.claude)] : []),
        ];
    this.errorClearer = new PilotErrorClearer(this.options.display, (message) =>
      this.options.log(message),
    );
    this.children = new CodexOwnedChildren(
      this.registry,
      (message) => this.options.log(message),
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
        child.useReceiptJournal(this.delivery.receiptJournal);
        return child;
      },
    );
  }

  get singleClaimAttempt(): boolean {
    return this.singleClaimOnly;
  }

  markStopped(): void {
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

  ownsAgent(agent: OwnedAgent): boolean {
    return this.profiles.some((profile) => profile.agent === agent);
  }

  ownedAgents(): OwnedAgent[] {
    return OWNED_AGENTS.filter((agent) => this.ownsAgent(agent));
  }

  private profileFor(
    request: EnsureBindingRequest,
  ): OwnedRuntimeProfile | undefined {
    if (this.conversationId !== undefined) return;
    return this.profiles.find((profile) => profileHandles(profile, request));
  }

  pilotFor(request: EnsureBindingRequest): CodexOwnedPilot | undefined {
    const profile = this.stopped ? undefined : this.profileFor(request);
    if (!profile) return;
    const { conversationId, epoch } = request.target;
    return this.children.acquire(conversationId, epoch, profile);
  }

  private wakePilot(
    pilot: CodexOwnedPilot,
    generation: number,
    deliverySequence: number,
    singleClaimAttempt?: boolean,
  ) {
    if (singleClaimAttempt !== undefined)
      pilot.singleClaimOnly = singleClaimAttempt;
    else if (generation > pilot.resumeGeneration) pilot.singleClaimOnly = false;
    pilot.resumeGeneration = Math.max(pilot.resumeGeneration, generation);
    pilot.deliverySequence = Math.max(pilot.deliverySequence, deliverySequence);
    return {
      kind: "wake" as const,
      pilot,
      singleClaimAttempt: pilot.singleClaimOnly,
    };
  }

  async resumePilotFor(
    request: EnsureBindingRequest,
    generation = 0,
    deliverySequence = 0,
  ): Promise<
    | { kind: "parked" }
    | { kind: "defer"; notBeforeMs: number }
    | { kind: "wake"; pilot: CodexOwnedPilot; singleClaimAttempt: boolean }
  > {
    if (this.stopped || !this.profileFor(request)) return { kind: "parked" };
    const { conversationId, epoch } = request.target;
    const existing = this.children.get(conversationId, epoch);
    if (existing) {
      if (!existing.closed)
        return this.wakePilot(existing, generation, deliverySequence);
      if (
        generation <= existing.resumeGeneration &&
        deliverySequence <= existing.deliverySequence
      )
        return { kind: "parked" };
      await existing.close();
      if (this.stopped) return { kind: "parked" };
    }
    const decision = this.registry.wakeDecision(
      conversationId,
      epoch,
      generation,
      deliverySequence,
      Date.now(),
    );
    if (decision.kind !== "wake") return decision;
    const pilot = this.pilotFor(request);
    if (!pilot) return { kind: "parked" };
    return this.wakePilot(
      pilot,
      generation,
      deliverySequence,
      decision.singleClaimAttempt,
    );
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

  useReceiptJournal(journal: DeliveryReceiptJournal | undefined): void {
    this.delivery.receiptJournal = journal;
  }

  register(legacy: RuntimeDriver): RuntimeDriver {
    return this.driverFor("codex", legacy);
  }

  ownedDriver(agent: OwnedAgent): RuntimeDriver {
    return this.driverFor(agent, ownedOnlyDriver(agent));
  }

  private driverFor(agent: OwnedAgent, legacy: RuntimeDriver): RuntimeDriver {
    const prefix = OWNED_RUNTIMES[agent].checkpointPrefix;
    return createOwnedPilotDriver(legacy, {
      agent,
      ownsCheckpoint: (handle) => handle.startsWith(prefix),
      start: (request) => {
        const profile = this.profileFor(request);
        if (profile?.agent !== agent) return;
        if (this.stopped)
          return Promise.resolve({
            state: "failed-before-effect",
            failure: {
              code: ownedFailureCode(agent, "STOPPED"),
              message: `Owned ${ownedLabel(agent)} pilot is stopped`,
              retryable: true,
            },
          });
        const { conversationId, epoch } = request.target;
        return this.children
          .acquire(conversationId, epoch, profile)
          .start(request);
      },
      stop: (binding) => this.pilotOwning(binding)?.close(),
    });
  }

  private open(spec: StartSpec | ResumeSpec): Promise<ProviderOwnedSession> {
    return (this.opening = this.openProvider(spec));
  }

  private async openProvider(
    spec: StartSpec | ResumeSpec,
  ): Promise<ProviderOwnedSession> {
    const opened = await openOwnedProvider(
      this.adapter,
      {
        provider: this.runtime.provider,
        command: this.runtime.command,
        retainRaw: (frame) => {
          this.display.retain(frame);
          this.promptCards.retain(frame);
        },
        receiptJournal: this.delivery.receiptJournal,
      },
      spec,
      this.controller.signal,
    );
    this.adapter = opened.adapter;
    return opened.session;
  }

  private async start(
    request: RuntimeStartRequest,
  ): Promise<RuntimeStartResult> {
    const started = await startOwnedPilotSession(
      this.runtime,
      request,
      (spec) => this.open(spec),
      () => this.close(),
    );
    if (started.session) this.session = started.session;
    return started.result;
  }

  private resetUnclaimed(): void {
    if (this.stopping) return;
    this.claiming = undefined;
    this.controller = new AbortController();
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

  private async edge<T>(
    operation: string,
    request: object,
    parse: (input: unknown) => EdgeParseResult<T>,
    signal: AbortSignal = this.controller.signal,
  ): Promise<T> {
    return readEdge(
      this.edgeResponse.bind(this),
      signal,
      operation,
      request,
      parse,
    );
  }

  private edgeResponse(
    operation: string,
    request: object,
    signal: AbortSignal,
  ): Promise<Response> {
    return postOwnedEdgeResponse(
      this.options.siteUrl,
      this.options.bearer,
      operation,
      request,
      signal,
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
    const reopen = await this.runtime.reopen(binding, request);
    const previous = claim.last_event_seq ?? 0;
    let pending;
    try {
      pending = await this.delivery.nextPermit(claim, this.controller.signal);
    } catch (error) {
      if (
        this.controller.signal.aborted ||
        error instanceof CodexPilotLeaseLost
      )
        throw error;
      this.options.log(
        `[owned-codex] could not read the delivery head: ${String(error)}`,
      );
      this.activation = undefined;
      return;
    }
    if (!this.delivery.receiptJournal)
      throw new Error(
        "Owned Codex requires a durable delivery receipt journal",
      );
    if (this.session) {
      if (previous !== 0)
        throw new Error("Fresh owned Codex binding already has events");
      if ((await this.session.close()).status !== "closed")
        throw new Error("Could not close the provisional owned Codex session");
    }
    await this.delivery.pruneSettledReceipts(
      claim.session,
      reopen.checkpoint,
      pending?.delivery_id,
      this.controller.signal,
    );
    const scope = {
      session: claim.session,
      run: claim.run,
      fencing_token: claim.fencing_token,
      cwd: request.target.projectPath,
      afterSeq: Math.max(previous, 1),
      options: reopen.options,
    };
    this.session = await this.open(
      reopen.resume
        ? {
            ...scope,
            checkpoint: reopen.checkpoint,
            inDoubtDeliveryIds: pending ? [pending.delivery_id] : [],
          }
        : scope,
    );
    this.events.prepare(claim);
    if (previous === 0) {
      const event: CanonicalEvent = {
        v,
        session: claim.session,
        run: claim.run,
        seq: 1,
        at: Date.now(),
        source: "provider",
        turn: null,
        kind: "session.started",
        body: {
          machine: binding.ownerDeviceId,
          provider: this.runtime.provider.agent,
        },
      };
      await this.events.appendEvent(claim, event);
    }
    await this.events.startWatching();
    const session = this.session;
    const recovery =
      previous > 0 && this.options.bearer && session.getPendingPrompts
        ? this.promptCards.recover(
            claim.session,
            this.options.bearer,
            this.options.display.syncService,
            session.getPendingPrompts,
            this.controller.signal,
          )
        : Promise.resolve();
    await recovery;
    this.controller.signal.throwIfAborted();
    await this.errorClearer.clear(
      claim.session,
      this.controller.signal,
      () => !this.stopping && this.isCurrent(),
    );
    this.controller.signal.throwIfAborted();
    this.eventWriter = this.writeEvents(
      claim,
      session,
      binding,
      request.configuration.model,
    ).catch((error) => {
      this.options.log(`[owned-codex] event writer stopped: ${String(error)}`);
    });
    void this.eventWriter.then(() => {
      void this.close().catch(() => {});
    });
    this.deliveryReady = true;
    this.registry.clear(claim.session, claim.run);
    this.startRelayContact(claim, binding);
  }

  private startRelayContact(claim: ClaimGrant, binding: ReadyBinding): void {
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
      if (error instanceof CodexPilotLeaseLost) await this.close();
      throw error;
    }
  }

  private writeEvents(
    claim: ClaimGrant,
    session: ProviderOwnedSession,
    binding: ReadyBinding,
    model: string | undefined,
  ): Promise<void> {
    return writeOwnedPilotEvents({
      claim,
      session,
      binding,
      model,
      signal: this.controller.signal,
      options: this.options,
      events: this.events,
      delivery: this.delivery,
      promptCards: this.promptCards,
      display: this.display,
      publishDelta: () => this.relay?.publishDelta,
      onProgress: () => (this.streamProgress += 1),
    });
  }

  private scheduleRenewal(claim: ClaimGrant, duration: number): void {
    if (this.controller.signal.aborted) return;
    this.renewal = setTimeout(() => {
      this.renewalTask = (async () => {
        const signal = this.controller.signal;
        const progress = this.streamProgress;
        this.consecutiveLivenessMisses = await checkPilotRenewalLiveness({
          signal,
          session: this.deliveryReady ? this.session : undefined,
          streamProgress: progress,
          progressAtRenewal: this.progressAtRenewal,
          consecutiveMisses: this.consecutiveLivenessMisses,
          maxConsecutiveMisses: maxConsecutiveLivenessMisses,
          sessionId: claim.session,
          display: this.options.display,
          currentProgress: () => this.streamProgress,
        });
        const started = performance.now();
        const result = await this.edge(
          "renew",
          { v, ...deliveryFence(claim) },
          parseRenewResponse,
          signal,
        );
        if (result.status !== "renewed")
          throw new Error("Owned Codex lease expired");
        this.leaseDeadline = started + result.lease_ms;
        this.relay?.update([
          { ...deliveryFence(claim), deadline: this.leaseDeadline },
        ]);
        this.progressAtRenewal = progress;
        this.scheduleRenewal(claim, result.lease_ms);
      })();
      void this.renewalTask.catch((error) => {
        this.options.log(
          `[owned-codex] lease renewal failed: ${String(error)}`,
        );
        if (!this.deliveryReady && !this.stopping) this.markParkFailure();
        void this.close().catch(() => {});
      });
    }, duration / 2);
    this.renewal.unref();
  }

  async failResume(
    binding: ReadyBinding,
    message: string,
    retryAfterMs?: number,
    onReport?: () => void,
  ): Promise<void> {
    this.markParkFailure(retryAfterMs);
    onReport?.();
    await reportPilotFailure(
      this.options.display,
      this.options.log,
      binding,
      message,
    );
    await this.close();
  }

  close(): Promise<void> {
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
    await closePilots([this, ...this.children.values()]);
    this.registry.clearAll();
  }

  private async proveStopOrRelease(claim: ClaimGrant): Promise<unknown> {
    const move = this.sourceMove;
    const release = () =>
      this.edge(
        "release",
        { v, ...deliveryFence(claim) },
        parseReleaseResponse,
        AbortSignal.timeout(10_000),
      );
    if (!move) return release();
    const request = {
      v,
      ...deliveryFence(claim),
      move_id: move.moveId,
      boot: move.binding.daemonBootId,
      runtime: move.binding.runtimeId,
    };
    for (let delay = 500; ; delay = Math.min(delay * 2, 5_000)) {
      try {
        const proof = await this.edge(
          "move.source-stopped",
          request,
          parseMoveSourceStoppedResponse,
          AbortSignal.timeout(10_000),
        );
        if (proof.status === "stale") return release();
        if (this.conversationId)
          this.registry.markMoved(this.conversationId, this.epoch);
        return proof;
      } catch (error) {
        this.options.log(`[owned-codex] stop proof failed: ${String(error)}`);
        if (performance.now() + delay >= this.leaseDeadline) return undefined;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  private async closeOwned(): Promise<void> {
    if (this.sourceMove) await this.draining?.catch(() => {});
    this.controller.abort();
    clearTimeout(this.renewal);
    this.errorClearer.cancel();
    await this.claiming?.catch(() => {});
    await this.renewalTask?.catch(() => {});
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
      promptCards: this.promptCards,
      syncService: this.options.display.syncService,
      delivery: this.delivery,
      releaseLease: claim ? () => this.proveStopOrRelease(claim) : undefined,
    });
    if (disposed) this.adapter = undefined;
    if (!stopped) {
      this.session = session;
      this.stopping = true;
      throw new Error("Owned Codex cleanup could not be confirmed");
    }
    this.session = undefined;
    this.adapter = undefined;
  }
}

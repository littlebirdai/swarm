import { CodexPilotLeaseBusy } from "./codex-pilot-delivery.js";
import { basename } from "node:path";
import { randomUUID } from "node:crypto";
import {
  OWNED_RUNTIMES,
  type OwnedAgent,
  type ReadyBinding,
} from "@codecast/agent-clients/executionBinding";
import type { ClaimGrant } from "@codecast/edge-client";
import {
  EDGE_PROTOCOL_VERSION as v,
  parseMoveSourceStoppedResponse,
  parseReleaseResponse,
  parseRenewResponse,
  STEER_BATON_CAPABILITY,
  parseClaimResponse,
  type EdgeParseResult,
} from "@codecast/edge-contract";
import type {
  ProviderAdapterClient,
  ProviderOwnedSession,
} from "@codecast/provider-adapter";
import type { StartSpec } from "@codecast/provider-contract";
import type { OwnedAccount } from "./provider-env.js";
import { TerminalEventRejected } from "../terminal/terminal-lifecycle.js";
import {
  deliveryFence,
  type CodexPilotDelivery,
} from "./codex-pilot-delivery.js";
import {
  publishOwnedStatus,
  type CodexPilotDisplay,
  type CodexPilotDisplayEffect,
} from "./codex-pilot-display.js";
import type { CodexPilotEvents } from "./codex-pilot-events.js";
import {
  isPromptStateEvent,
  type CodexPilotPromptCards,
} from "./codex-pilot-prompt-cards.js";
import { createCodexPilotDeltaPublisher } from "./codex-pilot-token-deltas.js";
import {
  OwnedOpenError,
  PILOT_RESUME_BUSY_ERROR,
  PilotErrorClearer,
  syncOwnedWorktreeLocation,
  type PilotOptions,
} from "./codex-pilot-settings.js";
import {
  ownedFailureCode,
  ownedLabel,
  type OwnedRuntimeProfile,
  type OwnedStart,
  type RuntimeDriver,
} from "./driver.js";
import {
  structuredFailure,
  type RuntimeStartRequest,
  type RuntimeStartResult,
} from "./types.js";

export { PILOT_RESUME_BUSY_ERROR, PilotErrorClearer };
export type SessionErrorOptions = {
  force?: boolean;
  failed?: boolean;
  epoch?: number;
  onlyIfEquals?: string;
  throwOnError?: boolean;
};

export function createOwnedPilotDriver(
  legacy: RuntimeDriver,
  agent: OwnedAgent,
  owned: {
    select: (request: RuntimeStartRequest) => OwnedRuntimeProfile | undefined;
    stopped: () => boolean;
    start: (
      request: RuntimeStartRequest,
      profile: OwnedRuntimeProfile,
    ) => Promise<RuntimeStartResult>;
    stop: (binding: ReadyBinding) => Promise<void> | undefined;
  },
): RuntimeDriver {
  const label = ownedLabel(agent);
  const ownsCheckpoint = (handle: string) =>
    handle.startsWith(OWNED_RUNTIMES[agent].checkpointPrefix);
  const start = (request: RuntimeStartRequest) => {
    const profile = owned.select(request);
    if (!request.requiredCapabilities.includes(STEER_BATON_CAPABILITY))
      return legacy.start(request);
    if (owned.stopped())
      return Promise.resolve({
        state: "failed-before-effect" as const,
        failure: {
          code: ownedFailureCode(agent, "STOPPED"),
          message: `Owned ${label} pilot is stopped`,
          retryable: true,
        },
      });
    if (profile?.agent !== agent)
      return Promise.resolve({
        state: "failed-before-effect" as const,
        failure: {
          code: ownedFailureCode(agent, "VERSION_UNAVAILABLE"),
          message: `Owned launch failed: the installed ${label} version changed or could not be checked`,
          retryable: true,
        },
      });
    return owned.start(request, profile);
  };
  return {
    id: `${agent}-${legacy.transport}-with-owned-pilot-v1`,
    transport: legacy.transport,
    supportedAgents: legacy.supportedAgents,
    capabilities: [...legacy.capabilities, STEER_BATON_CAPABILITY],
    start,
    adopt: (request) =>
      request.requiredCapabilities.includes(STEER_BATON_CAPABILITY) ||
      (request.knownHandle && ownsCheckpoint(request.knownHandle.handle))
        ? Promise.resolve({
            state: "unknown",
            failure: {
              code: ownedFailureCode(agent, "START_UNCONFIRMED"),
              message: `Owned ${label} can resume only a ready binding`,
            },
          })
        : legacy.adopt(request),
    deliver: (request) =>
      ownsCheckpoint(request.binding.handle)
        ? Promise.resolve({
            state: "failed-before-effect",
            failure: {
              code: ownedFailureCode(agent, "DELIVERY_PENDING"),
              message: `Owned ${label} delivery is unavailable`,
            },
          })
        : legacy.deliver(request),
    stop: (binding) =>
      ownsCheckpoint(binding.handle)
        ? Promise.resolve(owned.stop(binding))
        : legacy.stop(binding),
    quarantine: (binding, reason) =>
      ownsCheckpoint(binding.handle)
        ? Promise.resolve(owned.stop(binding))
        : legacy.quarantine(binding, reason),
  };
}

export async function applyPilotDisplayEffect(
  options: PilotOptions["display"],
  conversationId: string,
  runtimeId: string,
  effect: CodexPilotDisplayEffect,
): Promise<void> {
  const { syncService, retryQueue, conversationCache, ...display } = options;
  switch (effect.type) {
    case "statusChanged": {
      const status = display.mapCodexAppServerThreadStatusToAgentStatus(
        effect.status,
      );
      if (status)
        display.sendAgentStatus(syncService, conversationId, runtimeId, status);
      break;
    }
    case "threadNameUpdated":
      await syncService.updateTitle(conversationId, effect.name);
      break;
    case "itemStarted":
      await display.trackTmuxSpawns(
        [effect.message],
        conversationId,
        syncService,
        conversationCache,
      );
      break;
    case "error":
      await syncService.setSessionError(conversationId, effect.message, {
        force: true,
      });
      break;
    case "messages":
      await display.syncMessagesBatch(
        effect.messages,
        conversationId,
        syncService,
        retryQueue,
      );
      break;
  }
}

export async function reportPilotFailure(
  display: PilotOptions["display"],
  log: (message: string) => void,
  binding: ReadyBinding,
  message: string,
  failed = false,
): Promise<void> {
  display.sendAgentStatus(
    display.syncService,
    binding.conversationId,
    binding.runtimeId,
    "stopped",
  );
  await display.syncService
    .setSessionError(binding.conversationId, message, {
      force: true,
      ...(failed ? { failed: true } : {}),
    })
    .catch((error) => {
      log(`[owned-codex] session error update failed: ${String(error)}`);
    });
}

export const ownedShutdownDrainMs = 5_000;
export async function closeOwnedProvider(
  log: (message: string) => void,
  session: ProviderOwnedSession | undefined,
  adapter: ProviderAdapterClient | undefined,
  shutdown = false,
) {
  async function cleanup<T>(name: string, step: () => T | Promise<T>) {
    try {
      return await step();
    } catch (error) {
      log(`[owned-codex] ${name} failed: ${String(error)}`);
    }
  }
  const drainDeadline = shutdown
    ? performance.now() + ownedShutdownDrainMs
    : Infinity;
  const close = cleanup("provider close", () => session?.close());
  const outcome =
    shutdown && session
      ? await Promise.race([close, Bun.sleep(1_000)])
      : await close;
  const confirmed = async () =>
    session?.processGone
      ? Boolean(
          await cleanup("process exit confirmation", () =>
            session.processGone!(),
          ),
        )
      : outcome?.status === "closed";
  let stopped = !session || (await confirmed());
  if (!stopped && session?.terminate) {
    for (const wait of [1_000, 5_000, 30_000]) {
      await cleanup("process group termination", () => session.terminate());
      const deadline = Math.min(performance.now() + wait, drainDeadline);
      while (!(stopped = await confirmed()) && performance.now() < deadline) {
        await Bun.sleep(
          Math.min(100, Math.max(0, deadline - performance.now())),
        );
      }
      if (stopped || performance.now() >= drainDeadline) break;
    }
  }
  const disposed =
    stopped &&
    (await cleanup("adapter disposal", async () => {
      await adapter?.dispose();
      return true;
    }));
  return { disposed, stopped, cleanup };
}

export async function closeOwnedPilotSession(deps: {
  log: (message: string) => void;
  session: ProviderOwnedSession | undefined;
  adapter: ProviderAdapterClient | undefined;
  eventWriter: Promise<void> | undefined;
  events: CodexPilotEvents;
  conversationId: string | undefined;
  epoch?: number;
  shutdown?: boolean;
  onConfirmed?: () => Promise<void>;
  promptCards: CodexPilotPromptCards;
  syncService: PilotOptions["display"]["syncService"];
  delivery: CodexPilotDelivery;
  onEventsDrained?: () => void;
  releaseLease?: () => Promise<unknown>;
}): Promise<{ disposed: boolean; stopped: boolean }> {
  const { stopped, disposed, cleanup } = await closeOwnedProvider(
    deps.log,
    deps.session,
    deps.adapter,
    deps.shutdown,
  );
  if (stopped) await cleanup("event writer cleanup", () => deps.eventWriter);
  deps.onEventsDrained?.();
  await cleanup("event cleanup", () => deps.events.close());
  if (deps.conversationId) {
    await cleanup("prompt card cleanup", () =>
      deps.promptCards.closeAll(
        deps.conversationId!,
        Date.now(),
        deps.syncService,
      ),
    );
  }
  await cleanup("image cleanup", () => deps.delivery.clearImages());
  if (stopped) await deps.onConfirmed?.();
  if (stopped && deps.session && deps.releaseLease) {
    await cleanup("lease release", deps.releaseLease);
  }
  if (stopped && deps.conversationId && deps.epoch !== undefined) {
    const { releaseOwnedWorktreeOccupancy } =
      await import("./owned-worktree.js");
    await releaseOwnedWorktreeOccupancy(deps.conversationId, deps.epoch);
  }
  return { disposed: Boolean(disposed), stopped: Boolean(stopped) };
}

export async function checkPilotRenewalLiveness(deps: {
  signal: AbortSignal;
  session: ProviderOwnedSession | undefined;
  streamProgress: number;
  progressAtRenewal: number;
  consecutiveMisses: number;
  maxConsecutiveMisses: number;
  sessionId: string;
  display: PilotOptions["display"];
  currentProgress: () => number;
}): Promise<number> {
  const responsive =
    deps.streamProgress !== deps.progressAtRenewal ||
    !deps.session?.checkLiveness ||
    (await deps.session.checkLiveness(deps.signal).catch(() => false));
  deps.signal.throwIfAborted();
  if (responsive || deps.streamProgress !== deps.currentProgress()) return 0;
  const misses = deps.consecutiveMisses + 1;
  if (misses >= deps.maxConsecutiveMisses) {
    if (deps.session) {
      deps.display.sendAgentStatus(
        deps.display.syncService,
        deps.sessionId,
        deps.session.getCheckpoint(),
        "stopped",
      );
    }
    throw new Error("The owned agent process stopped responding");
  }
  return misses;
}

export async function claimOwnedPilotRun(
  binding: ReadyBinding,
  edge: <T>(
    operation: string,
    request: object,
    parse: (input: unknown) => EdgeParseResult<T>,
  ) => Promise<T>,
  onBusy: (retryAfterMs: number) => Error,
): Promise<ClaimGrant> {
  const claim = await edge(
    "claim",
    {
      v,
      session: binding.conversationId,
      machine: binding.ownerDeviceId,
      boot: binding.daemonBootId,
      claim_id: randomUUID(),
    },
    parseClaimResponse,
  );
  if (claim.status === "busy") throw onBusy(claim.retry_after_ms);
  if (claim.status !== "granted") {
    throw new Error(`The owned pilot could not claim the run: ${claim.status}`);
  }
  return claim;
}

export async function closePilots(
  pilots: readonly { close(): Promise<void> }[],
) {
  const results = await Promise.allSettled(
    pilots.map((pilot) => pilot.close()),
  );
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
  }
}

export async function postOwnedEdgeResponse(
  siteUrl: string,
  bearer: string | undefined,
  operation: string,
  request: object,
  signal: AbortSignal,
): Promise<Response> {
  const response = await fetch(new URL(`/edge/v1/${operation}`, siteUrl), {
    method: "POST",
    redirect: "error",
    headers: {
      Authorization: `Bearer ${bearer}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(request),
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  });
  if (!response.ok) {
    const message = `Owned Codex ${operation} failed with HTTP ${response.status}`;
    if (
      operation === "events.append" &&
      response.status >= 400 &&
      response.status < 500 &&
      ![408, 425, 429].includes(response.status)
    )
      throw new TerminalEventRejected(message);
    throw new Error(message);
  }
  return response;
}

export async function writeOwnedPilotEvents(deps: {
  claim: ClaimGrant;
  session: ProviderOwnedSession;
  binding: ReadyBinding;
  model: string | undefined;
  signal: AbortSignal;
  options: PilotOptions;
  events: CodexPilotEvents;
  delivery: CodexPilotDelivery;
  promptCards: CodexPilotPromptCards;
  display: CodexPilotDisplay;
  profile: Pick<OwnedRuntimeProfile, "displaysMessages" | "observe">;
  publishDelta?: () =>
    | ((delta: {
        session: string;
        run: number;
        turn: string;
        message_id: string;
        delta_seq: number;
        text: string;
      }) => boolean)
    | undefined;
  onProgress: () => void;
  onPromptChange?: () => void;
}): Promise<void> {
  const { syncService, sendAgentStatus } = deps.options.display;
  const { conversationId, runtimeId } = deps.binding;
  const emitDelta = deps.publishDelta
    ? createCodexPilotDeltaPublisher({
        enabled: true,
        run: deps.claim.run,
        session: conversationId,
        publish: deps.publishDelta,
      })
    : undefined;
  for await (const event of deps.session.events) {
    deps.signal.throwIfAborted();
    deps.onProgress();
    if (event.kind === "message.delta") {
      emitDelta?.(event);
      continue;
    }
    await deps.events.appendEvent(
      deps.claim,
      deps.delivery.attributeTurnStart(event),
    );
    await deps.delivery.observe(event, deps.session, deps.signal);
    await deps.profile.observe(deps.binding, event);
    if (isPromptStateEvent(event)) deps.onPromptChange?.();
    await deps.promptCards
      .publish(event, deps.claim, deps.session, syncService, () => {
        sendAgentStatus(
          syncService,
          conversationId,
          runtimeId,
          "permission_blocked",
        );
      })
      .catch((error) =>
        deps.options.log(
          `[owned-codex] prompt card update failed: ${String(error)}`,
        ),
      );
    const sink = (effect: CodexPilotDisplayEffect) =>
      applyPilotDisplayEffect(
        deps.options.display,
        conversationId,
        runtimeId,
        effect,
      );
    await (
      deps.profile.displaysMessages
        ? deps.display.publish(runtimeId, event, sink, deps.model)
        : publishOwnedStatus(event, sink)
    ).catch((error) =>
      deps.options.log(`[owned-codex] display update failed: ${String(error)}`),
    );
  }
}

export async function startOwnedPilotSession(
  profile: OwnedRuntimeProfile,
  request: RuntimeStartRequest,
  open: (
    spec: StartSpec,
    account?: OwnedAccount,
  ) => Promise<ProviderOwnedSession>,
  onClose: () => Promise<void>,
  options: Pick<PilotOptions, "display" | "log">,
): Promise<OwnedStart> {
  try {
    const started = await profile.start(request, open);
    if (started.worktree && started.result.state === "started") {
      await syncOwnedWorktreeLocation(
        options.display,
        options.log,
        request.target.conversationId,
        started.result.handle.runtimeId,
        started.worktree,
      );
    }
    return started;
  } catch (error) {
    try {
      await onClose();
    } catch (closeError) {
      const failure = structuredFailure(
        ownedFailureCode(profile.agent, "START_AMBIGUOUS"),
        error,
      );
      return {
        result: {
          state: "ambiguous",
          failure: {
            ...failure,
            details: {
              closeError:
                closeError instanceof Error
                  ? closeError.message
                  : String(closeError),
            },
          },
        },
      };
    }
    if (error instanceof Error && error.name === "WorktreeWaitError")
      return {
        result: {
          state: "failed-before-effect",
          failure: structuredFailure(
            ownedFailureCode(profile.agent, "WORKTREE_WAIT"),
            error,
            true,
          ),
        },
      };
    return {
      result: {
        state: "ambiguous",
        failure: structuredFailure(
          ownedFailureCode(profile.agent, "START_AMBIGUOUS"),
          error,
        ),
      },
    };
  }
}

type ReleaseEdge = <T>(
  operation: string,
  request: object,
  parse: (input: unknown) => EdgeParseResult<T>,
  signal: AbortSignal,
) => Promise<T>;

export async function renewOwnedPilotLease(deps: {
  claim: ClaimGrant;
  signal: AbortSignal;
  session: ProviderOwnedSession | undefined;
  streamProgress: number;
  progressAtRenewal: number;
  consecutiveMisses: number;
  maxConsecutiveMisses: number;
  stopping: boolean;
  display: PilotOptions["display"];
  currentProgress: () => number;
  edge: ReleaseEdge;
}): Promise<{ misses: number; leaseMs: number; deadline: number }> {
  const misses = await checkPilotRenewalLiveness({
    signal: deps.signal,
    session: deps.session,
    streamProgress: deps.streamProgress,
    progressAtRenewal: deps.progressAtRenewal,
    consecutiveMisses: deps.consecutiveMisses,
    maxConsecutiveMisses: deps.maxConsecutiveMisses,
    sessionId: deps.claim.session,
    display: deps.display,
    currentProgress: deps.currentProgress,
  });
  const started = performance.now();
  const result = await deps.edge(
    "renew",
    {
      v,
      ...deliveryFence(deps.claim),
      ...(deps.stopping ? { stopping: true } : {}),
    },
    parseRenewResponse,
    deps.signal,
  );
  if (result.status !== "renewed") throw new Error("Owned Codex lease expired");
  return {
    misses,
    leaseMs: result.lease_ms,
    deadline: started + result.lease_ms,
  };
}

export async function proveStopOrRelease(deps: {
  claim: ClaimGrant;
  move: { moveId: string; binding: ReadyBinding } | undefined;
  edge: ReleaseEdge;
  markMoved: () => void;
  leaseDeadline: () => number;
  log: (message: string) => void;
}): Promise<unknown> {
  const { claim, move, edge } = deps;
  const release = () =>
    edge(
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
      const proof = await edge(
        "move.source-stopped",
        request,
        parseMoveSourceStoppedResponse,
        AbortSignal.timeout(10_000),
      );
      if (proof.status === "stale") return release();
      deps.markMoved();
      return proof;
    } catch (error) {
      deps.log(`[owned-codex] stop proof failed: ${String(error)}`);
      if (performance.now() + delay >= deps.leaseDeadline()) return undefined;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

export async function watchStuckOwnedProcess(input: {
  conversationId: string;
  epoch: number;
  agent: string;
  session: ProviderOwnedSession;
  display: PilotOptions["display"];
  log: PilotOptions["log"];
  stopped: () => boolean;
  settle: () => Promise<void>;
  setTimer: (timer: ReturnType<typeof setTimeout>) => void;
}): Promise<string> {
  const { ownedWorktreeCwd } = await import("./owned-worktree.js");
  const cwd = ownedWorktreeCwd(input.conversationId);
  const workspace = cwd ? ` Worktree ${basename(cwd)} stays locked.` : "";
  const message = `The ${input.agent} process ${input.session.getProcessId?.() ?? "unknown"} did not exit.${workspace}`;
  await input.display.syncService
    .setSessionError(input.conversationId, message, {
      force: true,
      epoch: input.epoch,
    })
    .catch((error) => input.log(String(error)));
  const poll = () => {
    if (input.stopped()) return;
    if (input.session.processGone?.())
      void input.settle().catch((error) => input.log(String(error)));
    else input.setTimer(setTimeout(poll, 30_000).unref());
  };
  input.setTimer(setTimeout(poll, 30_000).unref());
  return message;
}
export class OwnedPilotLeaseRenewal {
  private readonly signal = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  private progress = 0;
  private misses = 0;

  schedule(input: {
    claim: ClaimGrant;
    duration: number;
    stopping: () => boolean;
    log: PilotOptions["log"];
    snapshot: () => Pick<
      Parameters<typeof renewOwnedPilotLease>[0],
      "session" | "streamProgress" | "display" | "currentProgress" | "edge"
    >;
    renewed: (deadline: number) => void;
    failed: (error: unknown) => void;
  }): void {
    const signal = this.signal.signal;
    const schedule = (duration: number) => {
      if (signal.aborted) return;
      this.timer = setTimeout(() => {
        const current = input.snapshot();
        void renewOwnedPilotLease({
          ...current,
          signal,
          claim: input.claim,
          progressAtRenewal: this.progress,
          consecutiveMisses: this.misses,
          maxConsecutiveMisses: 3,
          stopping: input.stopping(),
        })
          .then(({ misses, leaseMs, deadline }) => {
            this.misses = misses;
            this.progress = current.streamProgress;
            input.renewed(deadline);
            schedule(leaseMs);
          })
          .catch((error) => {
            if (signal.aborted) return;
            if (input.stopping()) {
              input.log(
                `[owned-codex] lease renewal while stopping failed: ${String(error)}`,
              );
              schedule(Math.min(duration, 2_000));
            } else input.failed(error);
          });
      }, duration / 2).unref();
    };
    schedule(input.duration);
  }

  stop(): void {
    this.signal.abort();
    clearTimeout(this.timer);
  }
}

export function makeOwnedLeaseRenewal(input: {
  claim: ClaimGrant;
  stopping: () => boolean;
  progress: () => number;
  session: () => ProviderOwnedSession | undefined;
  options: PilotOptions;
  edge: Parameters<typeof renewOwnedPilotLease>[0]["edge"];
  renewed: (deadline: number) => void;
  close: () => Promise<void>;
}): Parameters<OwnedPilotLeaseRenewal["schedule"]>[0] {
  const { claim, stopping, progress, session, options, edge, renewed, close } =
    input;
  return {
    claim,
    duration: claim.lease_ms,
    stopping,
    log: options.log,
    snapshot: () => ({
      session: session(),
      streamProgress: progress(),
      display: options.display,
      currentProgress: progress,
      edge,
    }),
    renewed,
    failed: (error) => {
      options.log(`[owned-codex] lease renewal failed: ${String(error)}`);
      void close().catch(() => {});
    },
  };
}

export async function claimPilotWithDeadline(
  binding: ReadyBinding,
  edge: Parameters<typeof claimOwnedPilotRun>[1],
  onClaim: (claim: ClaimGrant, deadline: number) => void,
) {
  const started = performance.now();
  const claim = await claimOwnedPilotRun(
    binding,
    edge,
    (delay) => new CodexPilotLeaseBusy(delay),
  );
  onClaim(claim, started + claim.lease_ms);
  return claim;
}

export function startPilotEventWriter(
  deps: Parameters<typeof writeOwnedPilotEvents>[0],
  close: () => Promise<void>,
) {
  const writer = writeOwnedPilotEvents(deps).catch((error) => {
    deps.options.log(`[owned-codex] event writer stopped: ${String(error)}`);
  });
  void writer.then(close).catch(() => {});
  return writer;
}

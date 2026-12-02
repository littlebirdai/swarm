import type {
  ProviderAdapterClient,
  ProviderOwnedSession,
} from "@codecast/provider-adapter";
import type { StartSpec, ResumeSpec } from "@codecast/provider-contract";
import type { OwnedWorktreeInfo } from "./driver.js";
import {
  CodexPilotLeaseLost,
  type CodexPilotDelivery,
} from "./codex-pilot-delivery.js";
import type { OwnedAccount } from "./provider-env.js";
import { realpathSync, statSync } from "node:fs";
import { agentSpawnPath } from "../agentSpawnPath.js";
import { argumentValidationProblem } from "@codecast/convex-errors/convexErrors";
import {
  OWNED_RUNTIMES,
  type ReadyBinding,
} from "@codecast/agent-clients/executionBinding";
import type {
  ClaimGrant,
  PromptCommandPumpFacade,
} from "@codecast/edge-client";
import type { startRelayLiveness } from "@codecast/edge-client/relay-liveness";
import {
  EDGE_PROTOCOL_VERSION,
  type CanonicalEvent,
  type EdgeJson,
} from "@codecast/edge-contract";
import type { AgentStatus } from "@codecast/sessions/agentStatus";
import type { StableLaunchPrefs } from "@codecast/snippets/stableContext";
import type { ParsedMessage } from "../parser.js";
import type { RetryQueue } from "@codecast/transcript-ingest/retry-queue";
import type { SyncService } from "../syncService.js";
import { withWorktreeConfig } from "../worktreeEnv.js";
import { deliveryFence } from "./codex-pilot-delivery.js";
import * as policy from "./owned-definition-policy.js";
import type { CodexPilotDisplayEffect } from "./codex-pilot-display.js";
import { CodexAppServerRuntimeDriver } from "./drivers/codex-app-server.js";
import {
  OWNED_VERSION_TIMEOUT_MS,
  reopenSpec,
  type OwnedRuntimeProfile,
  type RuntimeDriver,
  type RuntimeDriverRegistry,
} from "./driver.js";
import {
  ExecutionCoordinatorError,
  type EnsureBindingRequest,
} from "./types.js";
import type { ClaudeOwnedOptions } from "./claude-owned-profile.js";
import type { OwnedPromptPilotNode } from "./owned-prompt-pump.js";

const sandboxes = [
  "read-only",
  "workspace-write",
  "danger-full-access",
] as const;
const approvals = ["untrusted", "on-failure", "on-request", "never"] as const;
export type Permissions = {
  sandbox: (typeof sandboxes)[number];
  approvalPolicy: (typeof approvals)[number];
};

export function checkpointOf(binding: ReadyBinding): { threadId: string } {
  const { threadId } = JSON.parse(
    binding.handle.slice(OWNED_RUNTIMES.codex.checkpointPrefix.length),
  );
  if (threadId !== binding.runtimeId)
    throw new Error("Invalid owned Codex checkpoint");
  return { threadId };
}

export type CodexPilotInstructions = (
  cwd: string,
  prefs: StableLaunchPrefs,
  conversationId: string,
) => Promise<{ text: string } | undefined>;

export type PilotOptions = {
  accountLifecycleGate?: import("../accountLifecycleGate.js").AccountLifecycleGate;
  siteUrl: string;
  bearer: string | undefined;
  command: () => readonly [string, ...string[]];
  codexAccount?: (request: EnsureBindingRequest) => OwnedAccount;
  permissions: () => Permissions;
  instructions: CodexPilotInstructions;
  claude?: ClaudeOwnedOptions;
  acp?: import("./acp-owned-profile.js").AcpPilotOptions;
  display: {
    syncService: SyncService;
    retryQueue: RetryQueue;
    conversationCache: Record<string, string>;
    mapCodexAppServerThreadStatusToAgentStatus: (
      status: Extract<
        CodexPilotDisplayEffect,
        { type: "statusChanged" }
      >["status"],
    ) => AgentStatus | null;
    sendAgentStatus: (
      service: SyncService,
      conversation: string,
      thread: string,
      status: AgentStatus,
    ) => void;
    trackTmuxSpawns: (
      messages: ParsedMessage[],
      conversation: string,
      service: SyncService,
      cache: Record<string, string>,
    ) => Promise<void>;
    syncMessagesBatch: (
      messages: ParsedMessage[],
      conversation: string,
      service: SyncService,
      retry: RetryQueue,
    ) => Promise<unknown>;
  };
  log: (message: string) => void;
};

export async function codexPilotSettings(
  instructions: CodexPilotInstructions,
  request: EnsureBindingRequest,
  cwd = request.target.projectPath,
): Promise<EdgeJson> {
  policy.assertDefinitionEnforceable("codex", request, policy.CODEX_SUPPORT);
  const stableMode = request.target.isolation?.stableMode;
  const stableExclude = request.target.isolation?.stableExclude;
  const prefs: StableLaunchPrefs = {
    ...(stableMode === "off" || stableMode === "solo" || stableMode === "team"
      ? { stable_mode: stableMode }
      : {}),
    ...(stableExclude?.length ? { stable_exclude: stableExclude } : {}),
  };
  const developerInstructions = (
    await instructions(cwd, prefs, request.target.conversationId)
  )?.text;
  return withWorktreeConfig({
    cwd,
    ...(request.configuration.model
      ? { model: request.configuration.model }
      : {}),
    sandbox: "read-only",
    approvalPolicy: "untrusted",
    ...(request.configuration.effort
      ? { config: { model_reasoning_effort: request.configuration.effort } }
      : {}),
    ...policy.codexDefinitionSettings(
      request.configuration.definition,
      developerInstructions,
    ),
  });
}

export function ownedProfiles(options: PilotOptions) {
  const { claude } = options;
  return {
    immediate: [] as readonly OwnedRuntimeProfile[],
    gated: async (): Promise<readonly OwnedRuntimeProfile[]> => {
      const { MIN_PROVIDER_VERSIONS } =
        await import("@codecast/provider-adapter");
      const profiles: OwnedRuntimeProfile[] = [
        codexOwnedProfile(
          options,
          OWNED_VERSION_TIMEOUT_MS,
          MIN_PROVIDER_VERSIONS.codex,
        ),
      ];
      if (claude) {
        const { claudeOwnedProfile } =
          await import("./claude-owned-profile.js");
        profiles.push(claudeOwnedProfile({ ...claude, log: options.log }));
      }
      const { acpOwnedProfiles } = await import("./acp-owned-profile.js");
      return [...profiles, ...acpOwnedProfiles(options)];
    },
  };
}

export function codexOwnedProfile(
  options: Pick<PilotOptions, "command" | "permissions" | "instructions"> &
    Partial<Pick<PilotOptions, "log" | "codexAccount">>,
  versionTimeoutMs = OWNED_VERSION_TIMEOUT_MS,
  minVersion = "0.153.4",
): OwnedRuntimeProfile {
  return {
    agent: "codex",
    provider: { agent: "codex", version: minVersion },
    isolation: OWNED_RUNTIMES.codex.transport,
    displaysMessages: true,
    versionStamp: () => {
      const file = Bun.which(options.command()[0], { PATH: agentSpawnPath() });
      if (!file) return "missing";
      try {
        const binary = realpathSync(file);
        const { mtimeMs, ino } = statSync(binary);
        return `${binary}:${mtimeMs}:${ino}`;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return "missing";
      }
    },
    async checkVersion(signal) {
      const { checkOwnedVersion, codexVersionCommand } =
        await import("./owned-agent-version.js");
      return checkOwnedVersion(
        codexVersionCommand(options.command()),
        "codex",
        versionTimeoutMs,
        undefined,
        signal,
      );
    },
    beforeSteer: () => {},
    observe: async () => {},
    command: options.command,
    async start(request, open) {
      const refused = policy.refusedStart(
        "codex",
        request,
        policy.CODEX_SUPPORT,
      );
      if (refused) return refused;
      const resolved =
        request.target.isolation?.isolated ||
        request.target.isolation?.worktreeName
          ? await (
              await import("./owned-worktree.js")
            ).resolveOwnedWorktree(request, options.log)
          : { cwd: request.target.projectPath };
      const { cwd, worktree } = resolved;
      const { resolveOwnedCodexAccount } =
        await import("./owned-launch-env.js");
      const session = await open(
        {
          session: request.target.conversationId,
          run: request.target.epoch,
          cwd,
          afterSeq: 1,
          fencing_token: request.operationId,
          options: await codexPilotSettings(options.instructions, request, cwd),
        },
        (options.codexAccount ?? resolveOwnedCodexAccount)(request),
      );
      const threadId = session.getCheckpoint();
      return {
        session,
        cwd,
        ...(worktree ? { worktree } : {}),
        result: {
          state: "started",
          handle: {
            runtimeId: threadId,
            handle:
              OWNED_RUNTIMES.codex.checkpointPrefix +
              JSON.stringify({ threadId }),
            actualAgent: "codex",
            transport: OWNED_RUNTIMES.codex.transport,
            capabilities: request.requiredCapabilities,
          },
        },
      };
    },
    async reopen(binding, request, provisionalWorktree) {
      const resolved = provisionalWorktree
        ? { cwd: provisionalWorktree.path, worktree: provisionalWorktree }
        : request.target.isolation?.isolated ||
            request.target.isolation?.worktreeName
          ? await (
              await import("./owned-worktree.js")
            ).resolveOwnedWorktree(request, options.log)
          : { cwd: request.target.projectPath };
      const { cwd, worktree } = resolved;
      const checkpoint = checkpointOf(binding);
      const { resolveOwnedCodexAccount } =
        await import("./owned-launch-env.js");
      return {
        checkpoint: checkpoint.threadId,
        resume: true,
        account: (options.codexAccount ?? resolveOwnedCodexAccount)(request),
        cwd,
        ...(worktree ? { worktree } : {}),
        options: await codexPilotSettings(options.instructions, request, cwd),
      };
    },
  };
}

export function startOwnedRelayContact(
  options: Pick<PilotOptions, "bearer" | "siteUrl" | "log">,
  provider: { readonly agent: string; readonly version: string },
  isolation: string,
  claim: ClaimGrant,
  binding: ReadyBinding,
  signal: AbortSignal,
  deadline: () => number,
  onRelay: (relay: ReturnType<typeof startRelayLiveness>) => void,
): void {
  const { bearer, siteUrl, log } = options;
  if (!bearer) return;
  const launchRelayPublisher = () => {
    void Promise.all([
      import("@codecast/edge-client"),
      import("@codecast/edge-client/relay-liveness"),
    ])
      .then(([{ createHttpEdgeTransport }, { startRelayLiveness }]) => {
        if (signal.aborted) return;
        const relay = startRelayLiveness(
          {
            transport: createHttpEdgeTransport(new URL("/edge/v1/", siteUrl), {
              Authorization: `Bearer ${bearer}`,
            }),
            hello: {
              machine: binding.ownerDeviceId,
              boot: binding.daemonBootId,
              providers: [{ name: provider.agent, version: provider.version }],
              runtimes: [{ host: "daemon", isolation }],
              capacity: {
                memory_total_bytes: 0,
                memory_available_bytes: 0,
                live_agents: 1,
              },
            },
          },
          signal,
          [{ ...deliveryFence(claim), deadline: deadline() }],
        );
        onRelay(relay);
        return relay.running;
      })
      .catch(() => {
        if (!signal.aborted) log("[owned-codex] relay liveness stopped");
      });
  };
  setImmediate(launchRelayPublisher).unref();
}

export function registerCodexExecutionDriver(
  registry: RuntimeDriverRegistry,
  pilot:
    | { driver(agent: "codex", legacy: RuntimeDriver): RuntimeDriver }
    | undefined,
  options: {
    client: ConstructorParameters<
      typeof CodexAppServerRuntimeDriver
    >[0]["io"]["client"];
    defaultPermissions: () => Permissions;
    threads: ReadonlyMap<string, { conversationId: string }>;
    isRunning: () => boolean;
    registerThread: ConstructorParameters<
      typeof CodexAppServerRuntimeDriver
    >[0]["io"]["registerThread"];
    teardownConversation: (conversationId: string) => Promise<unknown>;
  },
): void {
  const stopThread = async (threadId: string) => {
    const entry = options.threads.get(threadId);
    if (entry) await options.teardownConversation(entry.conversationId);
  };
  const legacy = new CodexAppServerRuntimeDriver({
    defaultPermissions: options.defaultPermissions,
    io: {
      client: options.client,
      registerThread: options.registerThread,
      inspectThread: async (id) =>
        !options.isRunning()
          ? "unknown"
          : options.threads.has(id)
            ? "alive"
            : "unknown",
      stopThread,
      quarantineThread: stopThread,
    },
  });
  registry.register(pilot?.driver("codex", legacy) ?? legacy);
}

export interface LazyOwnedPromptPump {
  start(): void;
  wake(): void;
  close(): Promise<void>;
}

export function createLazyOwnedPromptPump(options: {
  readonly pilot: OwnedPromptPilotNode;
  readonly machine: string;
  readonly boot: string;
  readonly fallbackPollMs?: number;
  readonly onLog: (message: string) => void;
}): LazyOwnedPromptPump {
  let closed = false;
  let loaded: PromptCommandPumpFacade | undefined;
  let pending: Promise<PromptCommandPumpFacade | undefined> | undefined;

  const ensure = (): Promise<PromptCommandPumpFacade | undefined> => {
    if (closed) return Promise.resolve(undefined);
    if (loaded) return Promise.resolve(loaded);
    pending ??= import("./owned-prompt-pump.js")
      .then(({ startOwnedPromptPump }) => {
        if (closed) return undefined;
        loaded = startOwnedPromptPump({
          pilot: options.pilot,
          machine: options.machine,
          boot: options.boot,
          fallbackPollMs: options.fallbackPollMs,
        });
        return loaded;
      })
      .catch((error) => {
        pending = undefined;
        options.onLog(`[owned-prompt-pump] failed to load: ${String(error)}`);
        return undefined;
      });
    return pending;
  };

  return {
    start: () => {
      void ensure();
    },
    wake: () => {
      void ensure().then((pump) => pump?.wake());
    },
    close: async () => {
      closed = true;
      const pump = loaded ?? (await pending);
      await pump?.close();
    },
  };
}

export const PILOT_RESUME_BUSY_ERROR =
  "Could not resume this session: the previous run still holds its lease.";

const initialErrorClearRetryMs = 1_000;
const maxErrorClearRetryMs = 16_000;
const maxErrorClearRetries = 5;

function isPermanentClearError(error: unknown): boolean {
  if (argumentValidationProblem(error)) return true;
  if (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    typeof (error as { status?: unknown }).status === "number"
  ) {
    const status = (error as { status: number }).status;
    if (status >= 400 && status < 500 && ![408, 425, 429].includes(status))
      return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  const httpMatch = /\bHTTP\s+(4\d\d)\b/i.exec(message);
  if (httpMatch) {
    const status = Number(httpMatch[1]);
    if (![408, 425, 429].includes(status)) return true;
  }
  return false;
}

export class PilotErrorClearer {
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly display: PilotOptions["display"],
    private readonly log: (message: string) => void,
  ) {}

  cancel(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  async clear(
    conversationId: string,
    signal: AbortSignal,
    isCurrent: () => boolean = () => true,
    extraError?: string,
  ): Promise<void> {
    this.cancel();
    if (signal.aborted || !isCurrent()) return;
    const targets = [
      PILOT_RESUME_BUSY_ERROR,
      ...(extraError && extraError !== PILOT_RESUME_BUSY_ERROR
        ? [extraError]
        : []),
    ];
    const attempt = async () => {
      for (const onlyIfEquals of targets) {
        await this.display.syncService.setSessionError(
          conversationId,
          undefined,
          { force: true, onlyIfEquals, throwOnError: true },
        );
      }
    };
    try {
      await attempt();
      return;
    } catch (error) {
      this.log(`[owned-codex] session error clear failed: ${String(error)}`);
      if (isPermanentClearError(error)) return;
    }
    this.scheduleRetry(
      attempt,
      signal,
      isCurrent,
      initialErrorClearRetryMs,
      maxErrorClearRetries,
    );
  }

  private scheduleRetry(
    attempt: () => Promise<void>,
    signal: AbortSignal,
    isCurrent: () => boolean,
    delayMs: number,
    remaining: number,
  ): void {
    if (remaining <= 0 || signal.aborted || !isCurrent()) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (signal.aborted || !isCurrent()) return;
      void attempt().catch((error) => {
        if (isPermanentClearError(error)) return;
        this.scheduleRetry(
          attempt,
          signal,
          isCurrent,
          Math.min(maxErrorClearRetryMs, delayMs * 2),
          remaining - 1,
        );
      });
    }, delayMs);
    this.timer.unref();
  }
}

export class OwnedOpenError extends Error {
  constructor(
    message: string,
    readonly terminal: boolean,
  ) {
    super(message);
    this.name = "OwnedOpenError";
  }
}

export function isTerminalOwnedFailure(error: unknown): boolean {
  if (error instanceof OwnedOpenError) return error.terminal;
  if (
    error instanceof ExecutionCoordinatorError &&
    (error.code === "START_BUSY" ||
      error.code === "START_HELD" ||
      error.failure?.retryable === true)
  )
    return false;
  if (
    error instanceof Error &&
    ["AbortError", "WorktreeWaitError"].includes(error.name)
  )
    return false;
  const message = error instanceof Error ? error.message : String(error);
  if (
    /\bHTTP\s+(?:408|425|429|5\d\d)\b/iu.test(message) ||
    /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch failed|network|aborted|lease|busy)\b/iu.test(
      message,
    )
  ) {
    return false;
  }
  return true;
}

export async function reportOwnedOpenFailure(
  display: PilotOptions["display"],
  log: (message: string) => void,
  binding: ReadyBinding,
  error: unknown,
): Promise<string> {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof Error && error.name === "WorktreeWaitError")
    return message;
  const terminal = isTerminalOwnedFailure(error);
  display.sendAgentStatus(
    display.syncService,
    binding.conversationId,
    binding.runtimeId,
    "stopped",
  );
  await display.syncService
    .setSessionError(binding.conversationId, message, {
      force: true,
      epoch: binding.epoch,
      ...(terminal ? { failed: true } : {}),
    })
    .catch((err) => {
      log(`[owned-codex] session error update failed: ${String(err)}`);
    });
  return message;
}

export async function reportOwnedStartError(
  display: PilotOptions["display"],
  log: (message: string) => void,
  conversationId: string,
  epoch: number,
  error: unknown,
): Promise<void> {
  if (!isTerminalOwnedFailure(error)) return;
  const message = error instanceof Error ? error.message : String(error);
  await display.syncService
    .setSessionError(conversationId, message, {
      force: true,
      epoch,
    })
    .catch((err) => {
      log(`[owned-codex] start error update failed: ${String(err)}`);
    });
}

export async function syncOwnedWorktreeLocation(
  display: PilotOptions["display"],
  log: (message: string) => void,
  conversationId: string,
  runtimeId: string,
  worktree: {
    readonly name: string;
    readonly branch: string;
    readonly path: string;
  },
): Promise<void> {
  const sync = display.syncService as {
    updateProjectPath?: (
      sessionId: string,
      projectPath: string,
      gitRoot?: string,
      gitRemoteUrl?: string,
      extra?: Record<string, string | undefined>,
    ) => Promise<unknown>;
  };
  if (typeof sync.updateProjectPath !== "function") return;
  await sync
    .updateProjectPath(runtimeId, worktree.path, undefined, undefined, {
      conversation_id: conversationId,
      worktree_name: worktree.name,
      worktree_branch: worktree.branch,
    })
    .catch((err) => {
      log(`[owned-worktree] project_path update failed: ${String(err)}`);
    });
}

export function buildSessionStartedEvent(
  claim: Pick<ClaimGrant, "session" | "run" | "base_event_seq">,
  binding: Pick<ReadyBinding, "ownerDeviceId">,
  provider: string,
): CanonicalEvent {
  return {
    v: EDGE_PROTOCOL_VERSION,
    session: claim.session,
    run: claim.run,
    seq: (claim.base_event_seq ?? 0) + 1,
    at: Date.now(),
    source: "provider",
    turn: null,
    kind: "session.started",
    body: { machine: binding.ownerDeviceId, provider },
  };
}

export async function resumeOwnedProvider(input: {
  runtime: OwnedRuntimeProfile;
  binding: ReadyBinding;
  request: EnsureBindingRequest;
  claim: ClaimGrant;
  previous: number;
  provisionalWorktree?: OwnedWorktreeInfo;
  provisionalSession?: ProviderOwnedSession;
  adapter?: ProviderAdapterClient;
  display: PilotOptions["display"];
  log: PilotOptions["log"];
  delivery: CodexPilotDelivery;
  signal: AbortSignal;
  open: (
    spec: StartSpec | ResumeSpec,
    env: OwnedReopenEnv,
    account?: OwnedAccount,
  ) => Promise<ProviderOwnedSession>;
}): Promise<ProviderOwnedSession | undefined> {
  const { runtime, binding, request, claim, previous, delivery, signal } =
    input;
  signal.throwIfAborted();
  const reopen = await runtime.reopen(
    binding,
    request,
    input.provisionalWorktree,
  );
  if (reopen.worktree) {
    await syncOwnedWorktreeLocation(
      input.display,
      input.log,
      binding.conversationId,
      reopen.checkpoint,
      reopen.worktree,
    );
  }
  let pending;
  try {
    pending = await delivery.nextPermit(claim, signal);
  } catch (error) {
    if (signal.aborted || error instanceof CodexPilotLeaseLost) throw error;
    input.log(
      `[owned-codex] could not read the delivery head: ${String(error)}`,
    );
    return;
  }
  if (!delivery.receiptJournal || !delivery.steerJournal)
    throw new Error(
      "Owned Codex requires durable delivery receipt and steer journals",
    );
  if (input.provisionalSession) {
    if (previous !== (claim.base_event_seq ?? 0))
      throw new Error("Fresh owned Codex binding already has events");
    if ((await input.provisionalSession.close()).status !== "closed")
      throw new Error("Could not close the provisional owned Codex session");
    await input.adapter?.dispose();
  }
  const inDoubtDeliveryIds = await delivery.pruneSettledReceipts(
    claim,
    reopen.checkpoint,
    pending?.delivery_id,
    signal,
  );
  return input.open(
    reopenSpec(
      reopen,
      {
        session: claim.session,
        run: claim.run,
        fencing_token: claim.fencing_token,
        cwd: reopen.cwd ?? request.target.projectPath,
        afterSeq: Math.max(previous, (claim.base_event_seq ?? 0) + 1),
        options: reopen.options,
      },
      inDoubtDeliveryIds,
    ),
    reopen.env,
    reopen.account,
  );
}

type OwnedReopenEnv = Awaited<ReturnType<OwnedRuntimeProfile["reopen"]>>["env"];

export async function prepareOwnedPilotEvents(input: {
  claim: ClaimGrant;
  binding: ReadyBinding;
  session: ProviderOwnedSession;
  events: import("./codex-pilot-events.js").CodexPilotEvents;
  cards: import("./codex-pilot-prompt-cards.js").CodexPilotPromptCards;
  options: PilotOptions;
  provider: string;
  signal: AbortSignal;
}) {
  const { claim, binding, session, events, cards, options, provider, signal } =
    input;
  const fresh = (claim.last_event_seq ?? 0) === (claim.base_event_seq ?? 0);
  events.prepare(claim);
  if (fresh)
    await events.appendEvent(
      claim,
      buildSessionStartedEvent(claim, binding, provider),
    );
  await events.startWatching();
  if (!fresh && options.bearer && session.getPendingPrompts)
    await cards.recover(
      claim.session,
      options.bearer,
      options.display.syncService,
      session.getPendingPrompts,
      signal,
    );
}

export async function openPilotAdapter(
  input: Omit<
    Parameters<typeof import("./owned-provider.js").openOwnedPilotProvider>[0],
    "sync"
  > & { options: PilotOptions },
) {
  const { openOwnedPilotProvider } = await import("./owned-provider.js");
  return openOwnedPilotProvider({
    ...input,
    sync: input.options.display.syncService,
  });
}

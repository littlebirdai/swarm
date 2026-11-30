import {
  OWNED_RUNTIMES,
  type ReadyBinding,
} from "@codecast/agent-clients/executionBinding";
import type {
  ClaimGrant,
  PromptCommandPumpFacade,
} from "@codecast/edge-client";
import type { startRelayLiveness } from "@codecast/edge-client/relay-liveness";
import type { EdgeJson } from "@codecast/edge-contract";
import type { AgentStatus } from "@codecast/sessions/agentStatus";
import type { ParsedMessage } from "../parser.js";
import type { RetryQueue } from "../retryQueue.js";
import type { SyncService } from "../syncService.js";
import { withWorktreeConfig } from "../worktreeEnv.js";
import { deliveryFence } from "./codex-pilot-delivery.js";
import type { CodexPilotDisplayEffect } from "./codex-pilot-display.js";
import { CodexAppServerRuntimeDriver } from "./drivers/codex-app-server.js";
import type {
  OwnedRuntimeProfile,
  RuntimeDriver,
  RuntimeDriverRegistry,
} from "./driver.js";
import type { EnsureBindingRequest } from "./types.js";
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

export function checkpointOf(
  binding: ReadyBinding,
): Permissions & { threadId: string } {
  const { threadId, sandbox, approvalPolicy } = JSON.parse(
    binding.handle.slice(OWNED_RUNTIMES.codex.checkpointPrefix.length),
  );
  if (
    threadId !== binding.runtimeId ||
    !sandboxes.includes(sandbox) ||
    !approvals.includes(approvalPolicy)
  )
    throw new Error("Invalid owned Codex checkpoint");
  return { threadId, sandbox, approvalPolicy };
}

export type CodexPilotInstructions = (
  cwd: string,
  prefs: Record<string, never>,
  conversationId: string,
) => Promise<{ text: string } | undefined>;

export type PilotOptions = {
  siteUrl: string;
  bearer: string | undefined;
  command: () => readonly [string, ...string[]];
  permissions: () => Permissions;
  instructions: CodexPilotInstructions;
  claude?: ClaudeOwnedOptions;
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
  permissions: Permissions,
): Promise<EdgeJson> {
  const { sandbox, approvalPolicy } = permissions;
  const developerInstructions = (
    await instructions(
      request.target.projectPath,
      {},
      request.target.conversationId,
    )
  )?.text;
  return withWorktreeConfig({
    cwd: request.target.projectPath,
    ...(request.configuration.model
      ? { model: request.configuration.model }
      : {}),
    sandbox: request.target.isolation?.sandbox ?? sandbox,
    approvalPolicy: request.target.isolation?.approvalPolicy ?? approvalPolicy,
    ...(request.configuration.effort
      ? { config: { model_reasoning_effort: request.configuration.effort } }
      : {}),
    ...(developerInstructions ? { developerInstructions } : {}),
  });
}

export function ownedProfiles(options: PilotOptions) {
  const { claude } = options;
  return {
    immediate: [codexOwnedProfile(options)],
    gated: async (): Promise<readonly OwnedRuntimeProfile[]> => {
      if (!claude) return [];
      const { claudeOwnedProfile } = await import("./claude-owned-profile.js");
      return [claudeOwnedProfile(claude)];
    },
  };
}

export function codexOwnedProfile(
  options: Pick<PilotOptions, "command" | "permissions" | "instructions">,
): OwnedRuntimeProfile {
  return {
    agent: "codex",
    provider: { agent: "codex", version: "0.153.4" },
    isolation: OWNED_RUNTIMES.codex.transport,
    displaysMessages: true,
    checkVersion: null,
    beforeSteer: () => {},
    observe: async () => {},
    command: options.command,
    async start(request, open) {
      const defaults = options.permissions();
      const permissions = {
        sandbox: request.target.isolation?.sandbox ?? defaults.sandbox,
        approvalPolicy:
          request.target.isolation?.approvalPolicy ?? defaults.approvalPolicy,
      };
      const session = await open({
        session: request.target.conversationId,
        run: request.target.epoch,
        cwd: request.target.projectPath,
        afterSeq: 1,
        fencing_token: request.operationId,
        options: await codexPilotSettings(
          options.instructions,
          request,
          permissions,
        ),
      });
      const threadId = session.getCheckpoint();
      return {
        session,
        result: {
          state: "started",
          handle: {
            runtimeId: threadId,
            handle:
              OWNED_RUNTIMES.codex.checkpointPrefix +
              JSON.stringify({ threadId, ...permissions }),
            actualAgent: "codex",
            transport: OWNED_RUNTIMES.codex.transport,
            capabilities: request.requiredCapabilities,
          },
        },
      };
    },
    async reopen(binding, request) {
      const checkpoint = checkpointOf(binding);
      return {
        checkpoint: checkpoint.threadId,
        resume: true,
        options: await codexPilotSettings(
          options.instructions,
          request,
          checkpoint,
        ),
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

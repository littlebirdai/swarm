import type {
  OwnedAgent,
  ReadyBinding,
} from "@codecast/agent-clients/executionBinding";
import type {
  ProviderAdapterClient,
  ProviderAdapterOptions,
  ProviderOwnedSession,
  RawProviderFrame,
} from "@codecast/provider-adapter";
import type {
  DeliveryReceiptJournal,
  ResumeSpec,
  StartSpec,
} from "@codecast/provider-contract";
import { STABLE_ENV_MODE } from "@codecast/snippets/stableContext";
import type { OwnedAccount } from "./provider-env.js";
import type { OwnedRuntimeProfile } from "./driver.js";
import type { SyncService } from "../syncService";
import type { CodexPilotPromptCards } from "./codex-pilot-prompt-cards";
import { serveOwnedApprovalHook } from "./approval-hook-server";
import { claudeProjectInstructions } from "./approval-launch";
import { decideCodexPrompt } from "./approval-decision-client";
import { OwnedOpenError } from "./codex-pilot-settings.js";

export async function openOwnedProvider(
  adapter: ProviderAdapterClient | undefined,
  options: {
    provider: OwnedRuntimeProfile["provider"];
    command: () => readonly [string, ...string[]];
    retainRaw: (frame: RawProviderFrame) => void;
    receiptJournal: DeliveryReceiptJournal | undefined;
    env?: Readonly<Record<string, string | undefined>>;
    account?: OwnedAccount;
    onProcessSpawn?: (pid: number) => Promise<void>;
    claudeApprovalHookCommand?: string;
  } & Pick<
    ProviderAdapterOptions,
    | "onAppServerPrompt"
    | "onNoOpenTurnPrompt"
    | "onClaudePrompt"
    | "onAcpPrompt"
    | "acp"
    | "codexApprovalHookCommand"
    | "claudeProjectInstructions"
  >,
  spec: StartSpec | ResumeSpec,
  signal: AbortSignal,
): Promise<{
  adapter: ProviderAdapterClient;
  session: ProviderOwnedSession;
}> {
  const { createProviderAdapter } = await import("@codecast/provider-adapter");
  if (options.onProcessSpawn) {
    const { prepareOwnedProcess } = await import("./owned-worktree.js");
    await prepareOwnedProcess(spec.session, spec.run);
  }
  signal.throwIfAborted();
  if (options.account) {
    const { checkOwnedProviderSettings } =
      await import("./owned-launch-env.js");
    checkOwnedProviderSettings(options.account, spec.cwd);
  }
  const { ownedProviderEnv } = await import("./provider-env.js");
  const baseEnv = ownedProviderEnv(options.provider.agent, options.account, {
    [STABLE_ENV_MODE]: "off",
    CODECAST_RUN_ID: String(spec.run),
    ...options.env,
  });
  if (options.provider.agent === "codex") {
    const { checkCodexApprovalRules } =
      await import("./codex-approval-rules.js");
    checkCodexApprovalRules(spec.cwd, baseEnv.CODEX_HOME);
  }
  const nextAdapter =
    adapter ??
    createProviderAdapter({
      provider: options.provider,
      command: options.command(),
      env: baseEnv,
      onProcessSpawn: options.onProcessSpawn,
      retainRaw: options.retainRaw,
      receiptJournal: options.receiptJournal,
      uniquePromptIds: true,
      onAppServerPrompt: options.onAppServerPrompt,
      onNoOpenTurnPrompt: options.onNoOpenTurnPrompt,
      codexApprovalHookCommand: options.codexApprovalHookCommand,
      claudeProjectInstructions: options.claudeProjectInstructions,
      onClaudePrompt: options.onClaudePrompt,
      acp: options.acp,
      onAcpPrompt: options.onAcpPrompt,
    });
  const launch =
    options.provider.agent === "claude" && options.claudeApprovalHookCommand
      ? {
          ...spec,
          options: {
            ...(spec.options &&
            typeof spec.options === "object" &&
            !Array.isArray(spec.options)
              ? spec.options
              : {}),
            settings: (
              await import("./owned-launch-env.js")
            ).ownedClaudeSettings(baseEnv, options.claudeApprovalHookCommand),
          },
        }
      : spec;
  const result =
    "checkpoint" in launch
      ? await nextAdapter.resume(launch, signal)
      : await nextAdapter.start(launch, signal);
  if (result.status !== "opened") {
    throw new OwnedOpenError(
      "message" in result ? result.message : result.status,
      result.status === "refused" || result.status === "unsupported",
    );
  }
  return { adapter: nextAdapter, session: result.session };
}

async function ownedApprovalOptions(input: {
  spec: StartSpec;
  agent: OwnedAgent;
  currentHook?: Awaited<ReturnType<typeof serveOwnedApprovalHook>>;
  sync: SyncService;
  promptCards: CodexPilotPromptCards;
  checkpoint: () => string | undefined;
  token: () => string | undefined;
}) {
  const { spec, agent, sync, promptCards, checkpoint, token } = input;
  const hookAgent = agent === "codex" || agent === "claude" ? agent : undefined;
  const hook =
    input.currentHook ??
    (hookAgent
      ? await serveOwnedApprovalHook(hookAgent, sync, spec, checkpoint, token)
      : undefined);
  const { ACP_PROFILES, isAcpProviderAgent } =
    await import("@codecast/provider-adapter");
  return {
    hook,
    options: {
      codexApprovalHookCommand: agent === "codex" ? hook?.command : undefined,
      claudeApprovalHookCommand: agent === "claude" ? hook?.command : undefined,
      claudeProjectInstructions:
        agent === "claude" ? claudeProjectInstructions(spec.cwd) : undefined,
      acp: isAcpProviderAgent(agent) ? ACP_PROFILES[agent] : undefined,
      onAppServerPrompt: (
        prompt: Parameters<
          NonNullable<ProviderAdapterOptions["onAppServerPrompt"]>
        >[0],
      ) => promptCards.retainProviderPrompt("codex", prompt, spec.cwd),
      onClaudePrompt: (
        prompt: Parameters<
          NonNullable<ProviderAdapterOptions["onClaudePrompt"]>
        >[0],
      ) => promptCards.retainProviderPrompt("claude", prompt, spec.cwd),
      onAcpPrompt: (
        prompt: Parameters<
          NonNullable<ProviderAdapterOptions["onAcpPrompt"]>
        >[0],
      ) => promptCards.retainProviderPrompt("acp", prompt, spec.cwd),
      async onNoOpenTurnPrompt(
        prompt: Parameters<
          NonNullable<ProviderAdapterOptions["onNoOpenTurnPrompt"]>
        >[0],
      ) {
        const fence = token();
        if (fence !== undefined)
          await decideCodexPrompt(
            sync,
            prompt,
            {
              conversationId: spec.session,
              run: spec.run,
              fencingToken: fence,
              turn: null,
            },
            { cwd: spec.cwd },
          );
      },
    },
  };
}

function ownedWorktreeProcessRecorder(
  conversationId: string | undefined,
  epoch: number | undefined,
) {
  return async (pid: number) => {
    if (!conversationId || epoch === undefined) return;
    const { recordOwnedWorktreeProcess } = await import("./owned-worktree.js");
    await recordOwnedWorktreeProcess(conversationId, epoch, pid);
  };
}

export async function publishForeignHookStop(
  sync: SyncService,
  binding: ReadyBinding,
  message: string,
  token: string,
) {
  const { ConvexExecutionControlPlane } =
    await import("./convexControlPlane.js");
  const control = new ConvexExecutionControlPlane(sync);
  const disposition = await control.publishRuntimeDisposition(
    binding,
    "stopped",
    message,
    token,
  );
  if (!disposition.accepted) throw new Error("STALE_RUNTIME_DISPOSITION");
}

export async function openOwnedPilotProvider(input: {
  spec: StartSpec | ResumeSpec;
  env?: Readonly<Record<string, string | undefined>>;
  account?: OwnedAccount;
  runtime: OwnedRuntimeProfile;
  sync: SyncService;
  promptCards: CodexPilotPromptCards;
  approval: { hook?: Awaited<ReturnType<typeof serveOwnedApprovalHook>> };
  checkpoint: () => string | undefined;
  token: () => string | undefined;
  retain: (frame: RawProviderFrame) => void;
  receiptJournal: DeliveryReceiptJournal | undefined;
  signal: AbortSignal;
}) {
  const { spec, runtime, env, account, signal, receiptJournal } = input;
  const policy =
    runtime.agent === "codex" && account
      ? await (
          await import("./codex-launch-policy.js")
        ).codexLaunchPolicy(input.sync, account, spec.cwd, {
          conversationId: spec.session,
        })
      : undefined;
  const approval = await ownedApprovalOptions({
    ...input,
    agent: runtime.agent,
    currentHook: input.approval.hook,
  });
  input.approval.hook = approval.hook;
  const opened = await openOwnedProvider(
    undefined,
    {
      provider: runtime.provider,
      command: () => [...runtime.command(), ...(policy?.args ?? [])],
      retainRaw: (frame) => {
        if (runtime.displaysMessages) input.retain(frame);
      },
      ...approval.options,
      env,
      account,
      receiptJournal,
      onProcessSpawn: ownedWorktreeProcessRecorder(spec.session, spec.run),
    },
    spec,
    signal,
  );
  return { ...opened, launch: policy?.launch };
}

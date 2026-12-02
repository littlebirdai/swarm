import {
  OWNED_RUNTIMES,
  type ReadyBinding,
} from "@codecast/agent-clients/executionBinding";
import {
  ACP_PROFILES,
  ACP_PROVIDER_AGENTS,
  MIN_PROVIDER_VERSIONS,
  acpCommand,
  type AcpProviderAgent,
} from "@codecast/provider-adapter";
import {
  checkOwnedVersion,
  versionStamp,
  type VersionCommand,
} from "./owned-agent-version.js";
import {
  OWNED_VERSION_TIMEOUT_MS,
  type OwnedRuntimeProfile,
  type OwnedWorktreeInfo,
} from "./driver.js";
import type { EnsureBindingRequest } from "./types.js";
import {
  ACP_SUPPORT,
  assertDefinitionEnforceable,
  refusedStart,
} from "./owned-definition-policy.js";
import type { AcpFolderTrust } from "./acp-folder-trust.js";

export type AcpOwnedOptions = {
  agent: AcpProviderAgent;
  versionTimeoutMs: number;
  command?: () => VersionCommand;
  versionCommand?: () => VersionCommand;
  bindTranscript?: (
    conversationId: string,
    sessionId: string,
    cwd: string,
  ) => Promise<void>;
  trustFolder?: AcpFolderTrust;
  log?: (message: string) => void;
};

export function ownedAcpCommand(agent: AcpProviderAgent): VersionCommand {
  return acpCommand(ACP_PROFILES[agent]);
}

export function acpCheckpointOf(binding: ReadyBinding): { sessionId: string } {
  const agent = binding.actualAgent;
  if (agent !== "grok" && agent !== "antigravity")
    throw new Error("Invalid owned ACP checkpoint");
  const prefix = OWNED_RUNTIMES[agent].checkpointPrefix;
  if (!binding.handle.startsWith(prefix))
    throw new Error("Invalid owned ACP checkpoint");
  const { sessionId } = JSON.parse(binding.handle.slice(prefix.length));
  if (
    typeof sessionId !== "string" ||
    !sessionId ||
    sessionId !== binding.runtimeId
  )
    throw new Error("Invalid owned ACP checkpoint");
  return { sessionId };
}

async function ownedCwd(
  request: EnsureBindingRequest,
  log: ((message: string) => void) | undefined,
  provisional?: OwnedWorktreeInfo,
): Promise<{ cwd: string; worktree?: OwnedWorktreeInfo }> {
  if (provisional) return { cwd: provisional.path, worktree: provisional };
  if (
    request.target.isolation?.isolated ||
    request.target.isolation?.worktreeName
  )
    return (await import("./owned-worktree.js")).resolveOwnedWorktree(
      request,
      log,
    );
  return { cwd: request.target.projectPath };
}

export function acpOwnedProfile(options: AcpOwnedOptions): OwnedRuntimeProfile {
  const { agent } = options;
  const runtime = OWNED_RUNTIMES[agent];
  const command = options.command ?? (() => ownedAcpCommand(agent));
  const versionCommand =
    options.versionCommand ??
    ((): VersionCommand => [command()[0], "--version"]);
  const bind = async (conversationId: string, sessionId: string, cwd: string) =>
    options.bindTranscript?.(conversationId, sessionId, cwd);
  const trust = async (cwd: string) => {
    if (await options.trustFolder?.(agent, cwd))
      options.log?.(`[owned-${agent}] folder trust granted for ${cwd}`);
  };
  return {
    agent,
    provider: { agent, version: MIN_PROVIDER_VERSIONS[agent] },
    isolation: runtime.transport,
    displaysMessages: false,
    versionStamp: () => versionStamp(command()[0]),
    checkVersion(signal) {
      return checkOwnedVersion(
        versionCommand(),
        agent,
        options.versionTimeoutMs,
        undefined,
        signal,
      );
    },
    command,
    beforeSteer: () => {},
    observe: async () => {},
    async start(request, open) {
      const refused = refusedStart(agent, request, ACP_SUPPORT);
      if (refused) return refused;
      const { cwd, worktree } = await ownedCwd(request, options.log);
      await trust(cwd);
      const { model } = request.configuration;
      const session = await open({
        session: request.target.conversationId,
        run: request.target.epoch,
        cwd,
        afterSeq: 1,
        fencing_token: request.operationId,
        ...(model ? { options: { model } } : {}),
      });
      const sessionId = session.getCheckpoint();
      await bind(request.target.conversationId, sessionId, cwd);
      return {
        session,
        cwd,
        ...(worktree ? { worktree } : {}),
        result: {
          state: "started",
          handle: {
            runtimeId: sessionId,
            handle: runtime.checkpointPrefix + JSON.stringify({ sessionId }),
            actualAgent: agent,
            transport: runtime.transport,
            capabilities: request.requiredCapabilities,
          },
        },
      };
    },
    async reopen(binding, request, provisionalWorktree) {
      assertDefinitionEnforceable(agent, request, ACP_SUPPORT);
      const { sessionId } = acpCheckpointOf(binding);
      const { cwd, worktree } = await ownedCwd(
        request,
        options.log,
        provisionalWorktree,
      );
      await trust(cwd);
      await bind(binding.conversationId, sessionId, cwd);
      return {
        checkpoint: sessionId,
        resume: true,
        cwd,
        ...(worktree ? { worktree } : {}),
      };
    },
  };
}

export type AcpPilotOptions = Pick<
  AcpOwnedOptions,
  "bindTranscript" | "trustFolder"
> & {
  command?: (agent: AcpProviderAgent) => VersionCommand;
  versionCommand?: (agent: AcpProviderAgent) => VersionCommand;
};

export function acpOwnedProfiles(options: {
  acp?: AcpPilotOptions;
  log?: (message: string) => void;
}): OwnedRuntimeProfile[] {
  if (!options.acp) return [];
  const { bindTranscript, trustFolder, command, versionCommand } = options.acp;
  return ACP_PROVIDER_AGENTS.map((agent) =>
    acpOwnedProfile({
      agent,
      bindTranscript,
      trustFolder,
      command: command && (() => command(agent)),
      versionCommand: versionCommand && (() => versionCommand(agent)),
      versionTimeoutMs: OWNED_VERSION_TIMEOUT_MS,
      log: options.log,
    }),
  );
}

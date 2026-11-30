import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  OWNED_RUNTIMES,
  type ReadyBinding,
} from "@codecast/agent-clients/executionBinding";
import { claudeProjectsDirs } from "../claudeConfigDirs.js";
import type { AgentPermissionMode } from "../config/types.js";
import {
  checkOwnedVersion,
  type VersionCommand,
} from "./owned-agent-version.js";
import type { OwnedRuntimeProfile } from "./owned-runtime-profile.js";

const permissionModes = [
  "default",
  "acceptEdits",
  "plan",
  "dontAsk",
  "bypassPermissions",
] as const;

const sessionIdPattern =
  /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/iu;

export type ClaudePermissionMode = (typeof permissionModes)[number];

export type ClaudeOwnedOptions = {
  command: () => readonly [string, ...string[]];
  versionCommand: () => VersionCommand;
  versionTimeoutMs: number;
  permissionMode: () => ClaudePermissionMode;
  hasTranscript: (sessionId: string) => boolean;
  bindTranscript: (
    conversationId: string,
    sessionId: string,
    cwd: string,
  ) => Promise<void>;
};

export const OWNED_CLAUDE_PROVIDER = {
  agent: "claude",
  version: "2.1.319",
} as const;

export function ownedClaudePermissionMode(
  mode: AgentPermissionMode | undefined,
): ClaudePermissionMode {
  return mode === "default" ? "default" : "bypassPermissions";
}

export function ownedClaudeCommand(
  prefix: readonly string[],
  binary: string,
): readonly [string, ...string[]] {
  const [head = binary, ...rest] = [...prefix, binary];
  return [head, ...rest];
}

export function claudeSessionHasTranscript(
  sessionId: string,
  projectsDirs: readonly string[] = claudeProjectsDirs(),
): boolean {
  return projectsDirs.some((root) => {
    let projects: string[];
    try {
      projects = readdirSync(root);
    } catch {
      return false;
    }
    return projects.some((project) =>
      existsSync(join(root, project, `${sessionId}.jsonl`)),
    );
  });
}

export function claudeCheckpointOf(binding: ReadyBinding): {
  sessionId: string;
  permissionMode: ClaudePermissionMode;
} {
  const { sessionId, permissionMode } = JSON.parse(
    binding.handle.slice(OWNED_RUNTIMES.claude.checkpointPrefix.length),
  );
  if (
    typeof sessionId !== "string" ||
    !sessionIdPattern.test(sessionId) ||
    sessionId !== binding.runtimeId ||
    !permissionModes.includes(permissionMode)
  )
    throw new Error("Invalid owned Claude checkpoint");
  return { sessionId, permissionMode };
}

export function claudeOwnedProfile(
  options: ClaudeOwnedOptions,
): OwnedRuntimeProfile {
  return {
    agent: "claude",
    provider: OWNED_CLAUDE_PROVIDER,
    isolation: OWNED_RUNTIMES.claude.transport,
    displaysMessages: false,
    checkVersion: () =>
      checkOwnedVersion(
        options.versionCommand(),
        OWNED_CLAUDE_PROVIDER.version,
        options.versionTimeoutMs,
      ),
    command: options.command,
    async start(request) {
      const sessionId = randomUUID();
      const permissionMode = options.permissionMode();
      return {
        result: {
          state: "started",
          handle: {
            runtimeId: sessionId,
            handle:
              OWNED_RUNTIMES.claude.checkpointPrefix +
              JSON.stringify({ sessionId, permissionMode }),
            actualAgent: "claude",
            transport: OWNED_RUNTIMES.claude.transport,
            capabilities: request.requiredCapabilities,
          },
        },
      };
    },
    async reopen(binding, request) {
      const { sessionId, permissionMode } = claudeCheckpointOf(binding);
      await options.bindTranscript(
        binding.conversationId,
        sessionId,
        request.target.projectPath,
      );
      const resume = options.hasTranscript(sessionId);
      const { model } = request.configuration;
      return {
        checkpoint: sessionId,
        resume,
        options: {
          ...(resume ? {} : { sessionId }),
          permissionMode,
          ...(model ? { model } : {}),
        },
      };
    },
  };
}

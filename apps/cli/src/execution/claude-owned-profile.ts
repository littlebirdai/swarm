import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  OWNED_RUNTIMES,
  type ReadyBinding,
} from "@codecast/agent-clients/executionBinding";
import { claudeSendUuid } from "@codecast/provider-adapter";
import type { DeliveryReceiptJournal } from "@codecast/provider-contract";
import { parseClaudeArgs } from "../claudeSdk/options.js";
import type { AgentPermissionMode } from "../config/types.js";
import {
  checkOwnedVersion,
  describeVersionCheck,
} from "./owned-agent-version.js";
import {
  readClaudeCheckpoint,
  rotatedCheckpoint,
  writeClaudeCheckpoint,
  type ClaudeCheckpoint,
} from "./claude-owned-checkpoints.js";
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
  binary: () => string;
  spawnPrefix: () => readonly string[];
  permissionSetting: () => AgentPermissionMode | undefined;
  configuredArgs: () => string;
  projectsDirs: () => readonly string[];
  checkpointDir: () => string;
  versionTimeoutMs: number;
  expectEcho: (delivery: {
    messageId: string;
    conversationId: string;
    payload: string;
    exactUuid: string;
  }) => void;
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

function isPermissionMode(mode: unknown): mode is ClaudePermissionMode {
  return permissionModes.includes(mode as ClaudePermissionMode);
}

export function ownedClaudePermissionMode(
  configuredArgs: string,
  setting: AgentPermissionMode | undefined,
): ClaudePermissionMode {
  const configured = parseClaudeArgs(
    configuredArgs.split(/\s+/).filter(Boolean),
  );
  if (configured.permissionMode)
    return isPermissionMode(configured.permissionMode)
      ? configured.permissionMode
      : "default";
  if (configured.allowDangerouslySkipPermissions) return "default";
  return setting === "default" ? "default" : "bypassPermissions";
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
  projectsDirs: readonly string[],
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
    !isPermissionMode(permissionMode)
  )
    throw new Error("Invalid owned Claude checkpoint");
  return { sessionId, permissionMode };
}

export function claudeOwnedProfile(
  options: ClaudeOwnedOptions,
): OwnedRuntimeProfile {
  const command = () =>
    ownedClaudeCommand(options.spawnPrefix(), options.binary());
  const open = new Map<string, ClaudeCheckpoint>();
  const transcripts = new Map<string, string>();
  const store = (conversationId: string, checkpoint: ClaudeCheckpoint) => {
    writeClaudeCheckpoint(
      options.checkpointDir(),
      conversationId,
      checkpoint,
      open.keys(),
    );
    open.set(conversationId, checkpoint);
  };
  const follow = (conversationId: string, sessionId: string) => {
    const current = open.get(conversationId);
    if (!current || current.sessionId === sessionId) return;
    store(conversationId, { ...current, sessionId });
    return current;
  };
  const bind = async (conversationId: string, checkpoint: ClaudeCheckpoint) => {
    if (transcripts.get(conversationId) === checkpoint.sessionId) return;
    await options.bindTranscript(
      conversationId,
      checkpoint.sessionId,
      checkpoint.cwd,
    );
    transcripts.set(conversationId, checkpoint.sessionId);
  };
  return {
    agent: "claude",
    provider: OWNED_CLAUDE_PROVIDER,
    isolation: OWNED_RUNTIMES.claude.transport,
    displaysMessages: false,
    async checkVersion() {
      const check = await checkOwnedVersion(
        [...command(), "--version"],
        OWNED_CLAUDE_PROVIDER.version,
        options.versionTimeoutMs,
      );
      return {
        owned: check.status === "match",
        message: describeVersionCheck(
          "Claude Code",
          OWNED_CLAUDE_PROVIDER.version,
          check,
        ),
      };
    },
    command,
    beforeSteer(binding, { deliveryId, text }) {
      options.expectEcho({
        messageId: deliveryId,
        conversationId: binding.conversationId,
        payload: text,
        exactUuid: claudeSendUuid(deliveryId),
      });
    },
    async start(request) {
      const sessionId = randomUUID();
      const permissionMode = ownedClaudePermissionMode(
        options.configuredArgs(),
        options.permissionSetting(),
      );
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
    receiptJournal(journal: DeliveryReceiptJournal): DeliveryReceiptJournal {
      return {
        read: (session, checkpoint, signal) =>
          journal.read(session, checkpoint, signal),
        find: (session, checkpoint, deliveryId, signal) =>
          journal.find(session, checkpoint, deliveryId, signal),
        forget: (session, checkpoint, deliveryId, signal) =>
          journal.forget(session, checkpoint, deliveryId, signal),
        async record(session, checkpoint, receipt, signal) {
          const previous = sessionIdPattern.test(checkpoint)
            ? follow(session, checkpoint)
            : undefined;
          try {
            await journal.record(session, checkpoint, receipt, signal);
          } catch (error) {
            if (previous) store(session, previous);
            throw error;
          }
        },
      };
    },
    async observe(binding, event) {
      const next =
        event.kind === "context"
          ? rotatedCheckpoint(event.body.data)
          : undefined;
      const { conversationId, epoch } = binding;
      const current = open.get(conversationId);
      if (!next || current?.epoch !== epoch) return;
      follow(conversationId, next);
      await bind(conversationId, { ...current, sessionId: next });
    },
    async reopen(binding, request) {
      const { conversationId, epoch } = binding;
      const { permissionMode, ...handle } = claudeCheckpointOf(binding);
      const sessionId =
        readClaudeCheckpoint(options.checkpointDir(), conversationId, epoch)
          ?.sessionId ?? handle.sessionId;
      const cwd = request.target.projectPath;
      const checkpoint = { epoch, sessionId, cwd };
      store(conversationId, checkpoint);
      transcripts.delete(conversationId);
      await bind(conversationId, checkpoint);
      const resume = claudeSessionHasTranscript(
        sessionId,
        options.projectsDirs(),
      );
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

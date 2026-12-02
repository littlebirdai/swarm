import type { OwnedAccount } from "./provider-env.js";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  OWNED_RUNTIMES,
  type ReadyBinding,
} from "@codecast/agent-clients/executionBinding";
import {
  MIN_PROVIDER_VERSIONS,
  claudeSendUuid,
} from "@codecast/provider-adapter";
import type { DeliveryReceiptJournal } from "@codecast/provider-contract";
import { parseClaudeArgs } from "../claudeSdk/options.js";
import { checkOwnedVersion, versionStamp } from "./owned-agent-version.js";
import {
  readClaudeCheckpoint,
  rotatedCheckpoint,
  writeClaudeCheckpoint,
  type ClaudeCheckpoint,
} from "./claude-owned-checkpoints.js";
import type { OwnedRuntimeProfile } from "./driver.js";
import {
  assertDefinitionEnforceable,
  CLAUDE_SUPPORT,
  claudeDefinitionOptions,
  refusedStart,
} from "./owned-definition-policy.js";

const sessionIdPattern =
  /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/iu;

export type ClaudePermissionMode = "default" | "plan";

export type ClaudeOwnedOptions = {
  binary: () => string;
  spawnPrefix: () => readonly string[];
  launchArgs: () => readonly string[];
  projectsDirs: () => readonly string[];
  checkpointDir: () => string;
  versionTimeoutMs: number;
  account?: (
    request: Parameters<OwnedRuntimeProfile["reopen"]>[1],
  ) => OwnedAccount;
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
  log?: (message: string) => void;
};

export const OWNED_CLAUDE_PROVIDER = {
  agent: "claude",
  version: MIN_PROVIDER_VERSIONS.claude,
} as const;

function isPermissionMode(mode: unknown): mode is ClaudePermissionMode {
  return mode === "default" || mode === "plan";
}

export function ownedClaudePermissionMode(
  launchArgs: readonly string[],
): ClaudePermissionMode {
  const { permissionMode } = parseClaudeArgs([...launchArgs]);
  return permissionMode === "default" ? permissionMode : "default";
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
  const committed = new Map<string, Set<string>>();
  const queues = new Map<string, Promise<void>>();
  const closedEpochs = new Map<string, number>();
  const isOpen = (conversationId: string, epoch: number) =>
    open.get(conversationId)?.epoch === epoch;
  const serialize = <T>(
    conversationId: string,
    task: () => Promise<T>,
  ): Promise<T> => {
    const run = (queues.get(conversationId) ?? Promise.resolve()).then(task);
    const tail = run.then(
      () => {},
      () => {},
    );
    queues.set(conversationId, tail);
    void tail.then(() => {
      if (queues.get(conversationId) === tail) queues.delete(conversationId);
    });
    return run;
  };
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
  const record = async (
    journal: DeliveryReceiptJournal,
    epoch: number,
    ...[session, checkpoint, receipt, signal]: Parameters<
      DeliveryReceiptJournal["record"]
    >
  ) => {
    if (!sessionIdPattern.test(checkpoint))
      throw new Error("Owned Claude receipt names an invalid session id");
    if (!isOpen(session, epoch))
      throw new Error("Owned Claude receipt is not for the open epoch");
    const previous = follow(session, checkpoint);
    try {
      await journal.record(session, checkpoint, receipt, signal);
    } catch (error) {
      if (previous) rollBack(session, previous, checkpoint);
      throw error;
    }
    if (!isOpen(session, epoch)) return;
    const sessions = committed.get(session) ?? new Set<string>();
    sessions.add(checkpoint);
    committed.set(session, sessions);
  };
  const rollBack = (
    conversationId: string,
    previous: ClaudeCheckpoint,
    rotated: string,
  ) => {
    if (committed.get(conversationId)?.has(rotated)) return;
    if (isOpen(conversationId, previous.epoch)) {
      if (open.get(conversationId)?.sessionId === rotated)
        store(conversationId, previous);
      return;
    }
    const stored = readClaudeCheckpoint(
      options.checkpointDir(),
      conversationId,
      previous.epoch,
    );
    if (stored?.sessionId === rotated)
      writeClaudeCheckpoint(
        options.checkpointDir(),
        conversationId,
        previous,
        open.keys(),
      );
  };
  const bind = async (conversationId: string, checkpoint: ClaudeCheckpoint) => {
    if (transcripts.get(conversationId) === checkpoint.sessionId) return;
    await options.bindTranscript(
      conversationId,
      checkpoint.sessionId,
      checkpoint.cwd,
    );
    if (open.get(conversationId)?.sessionId === checkpoint.sessionId)
      transcripts.set(conversationId, checkpoint.sessionId);
  };
  return {
    agent: "claude",
    provider: OWNED_CLAUDE_PROVIDER,
    isolation: OWNED_RUNTIMES.claude.transport,
    displaysMessages: false,
    versionStamp: () => versionStamp(options.binary()),
    checkVersion(signal) {
      return checkOwnedVersion(
        [...command(), "--version"],
        "claude",
        options.versionTimeoutMs,
        undefined,
        signal,
      );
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
      const refused = refusedStart("claude", request, CLAUDE_SUPPORT);
      if (refused) return refused;
      const sessionId = randomUUID();
      const permissionMode =
        request.configuration.definition?.mode === "propose"
          ? "plan"
          : ownedClaudePermissionMode(options.launchArgs());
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
    receiptJournal(
      journal: DeliveryReceiptJournal,
      epoch: number,
    ): DeliveryReceiptJournal {
      return {
        read: (session, checkpoint, signal) =>
          journal.read(session, checkpoint, signal),
        find: (session, checkpoint, deliveryId, signal) =>
          journal.find(session, checkpoint, deliveryId, signal),
        forget: (session, checkpoint, deliveryId, signal) =>
          journal.forget(session, checkpoint, deliveryId, signal),
        record: (session, checkpoint, receipt, signal) =>
          serialize(session, () =>
            record(journal, epoch, session, checkpoint, receipt, signal),
          ),
      };
    },
    close: (conversationId, epoch) =>
      serialize(conversationId, async () => {
        closedEpochs.set(
          conversationId,
          Math.max(closedEpochs.get(conversationId) ?? epoch, epoch),
        );
        if (!isOpen(conversationId, epoch)) return;
        open.delete(conversationId);
        transcripts.delete(conversationId);
        committed.delete(conversationId);
      }),
    observe(binding, event) {
      const next =
        event.kind === "context"
          ? rotatedCheckpoint(event.body.data)
          : undefined;
      const { conversationId, epoch } = binding;
      if (!next) return Promise.resolve();
      return serialize(conversationId, async () => {
        const current = open.get(conversationId);
        if (!current || current.epoch !== epoch) return;
        follow(conversationId, next);
        await bind(conversationId, { ...current, sessionId: next });
      });
    },
    reopen: (binding, request) =>
      serialize(binding.conversationId, () => reopen(binding, request)),
  };
  async function reopen(
    binding: ReadyBinding,
    request: Parameters<OwnedRuntimeProfile["reopen"]>[1],
  ) {
    assertDefinitionEnforceable("claude", request, CLAUDE_SUPPORT);
    const { conversationId, epoch } = binding;
    const { permissionMode, ...handle } = claudeCheckpointOf(binding);
    if (
      epoch < (open.get(conversationId)?.epoch ?? epoch) ||
      epoch < (closedEpochs.get(conversationId) ?? epoch)
    )
      throw new Error("Owned Claude reopen is for a stale epoch");
    const sessionId =
      readClaudeCheckpoint(options.checkpointDir(), conversationId, epoch)
        ?.sessionId ?? handle.sessionId;
    const resolved =
      request.target.isolation?.isolated ||
      request.target.isolation?.worktreeName
        ? await (
            await import("./owned-worktree.js")
          ).resolveOwnedWorktree(request, options.log)
        : { cwd: request.target.projectPath };
    const { cwd, worktree } = resolved;
    const checkpoint = { epoch, sessionId, cwd };
    store(conversationId, checkpoint);
    transcripts.delete(conversationId);
    committed.delete(conversationId);
    await bind(conversationId, checkpoint);
    if (!isOpen(conversationId, epoch))
      throw new Error("Owned Claude conversation closed during reopen");
    const resume = claudeSessionHasTranscript(
      sessionId,
      options.projectsDirs(),
    );
    const {
      resolveOwnedClaudeAccount,
      resolveClaudeStableEnv,
      ownedClaudeSettings,
    } = await import("./owned-launch-env.js");
    const account = (options.account ?? resolveOwnedClaudeAccount)(request);
    const env = resolveClaudeStableEnv(request);
    const { model } = request.configuration;
    return {
      checkpoint: sessionId,
      resume,
      cwd,
      ...(worktree ? { worktree } : {}),
      env,
      account,
      options: {
        ...(resume ? {} : { sessionId }),
        permissionMode,
        settings: ownedClaudeSettings(env),
        ...(model ? { model } : {}),
        ...claudeDefinitionOptions(request.configuration.definition),
      },
    };
  }
}

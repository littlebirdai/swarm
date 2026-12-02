import * as path from "node:path";
import { OWNED_AGENTS } from "@codecast/agent-clients/executionBinding";
import type { AttachedFileRef } from "@codecast/daemon/fileAttachment";
import {
  createCodexOwnedPilot,
  type CodexOwnedPilot,
} from "../codex-owned-pilot.js";
import {
  registerCodexExecutionDriver,
  type PilotOptions,
} from "../codex-pilot-settings.js";
import type { ExecutionConvexTransport } from "../convexControlPlane.js";
import { claudeProjectsDirs } from "../../claudeConfigDirs.js";
import { deliveryEchoLedger } from "../../deliveryEchoLedger.js";
import type { ClaudeOwnedOptions } from "../claude-owned-profile.js";
import { trustOwnedAcpFolder } from "../acp-folder-trust.js";
import { OWNED_VERSION_TIMEOUT_MS, RuntimeDriverRegistry } from "../driver.js";
import {
  DaemonExecutionRuntime,
  getProcessExecutionRuntime,
} from "../index.js";
import type { FencedStartGate } from "../fenced-start-gate.js";

export type FencedRuntimeHost = {
  transport: ExecutionConvexTransport;
  startGate?: FencedStartGate;
  accountLifecycleGate?: PilotOptions["accountLifecycleGate"];
  ownerDeviceId: string;
  configDir: string;
  siteUrl: string;
  bearer?: string;
  codexCommand: PilotOptions["command"];
  codexPermissions: PilotOptions["permissions"];
  codexInstructions: PilotOptions["instructions"];
  claude: Omit<
    ClaudeOwnedOptions,
    "versionTimeoutMs" | "checkpointDir" | "projectsDirs" | "expectEcho"
  >;
  display: PilotOptions["display"];
  codexAppServer?: Parameters<typeof registerCodexExecutionDriver>[2];
  resolveImage: (storageId: string) => Promise<string | null>;
  resolveFile: (ref: AttachedFileRef) => Promise<string | null>;
  log: (message: string) => void;
};

export async function startFencedExecutionRuntime(
  host: FencedRuntimeHost,
): Promise<{
  ownedPilot: CodexOwnedPilot | undefined;
  fencedRuntime: DaemonExecutionRuntime;
}> {
  const ownedPilot = createCodexOwnedPilot({
    siteUrl: host.siteUrl,
    accountLifecycleGate: host.accountLifecycleGate,
    bearer: host.bearer,
    command: host.codexCommand,
    permissions: host.codexPermissions,
    instructions: host.codexInstructions,
    claude: {
      ...host.claude,
      versionTimeoutMs: OWNED_VERSION_TIMEOUT_MS,
      checkpointDir: () =>
        path.join(host.configDir, "owned-claude-checkpoints"),
      projectsDirs: () => claudeProjectsDirs(),
      expectEcho: (delivery) => deliveryEchoLedger().expect(delivery),
    },
    acp: {
      bindTranscript: host.claude.bindTranscript,
      trustFolder: trustOwnedAcpFolder,
    },
    display: host.display,
    log: host.log,
  });

  const registry = new RuntimeDriverRegistry();
  if (host.codexAppServer) {
    registerCodexExecutionDriver(registry, ownedPilot, host.codexAppServer);
  }
  if (ownedPilot)
    for (const agent of OWNED_AGENTS)
      if (agent !== "codex") registry.register(ownedPilot.driver(agent));

  const fencedRuntime = getProcessExecutionRuntime({
    transport: host.transport,
    ownerDeviceId: host.ownerDeviceId,
    reportStuck: async (id, epoch, pid, worktree, clear) => {
      const message = `The owned provider process ${pid} did not exit.${worktree ? ` Worktree ${worktree} stays locked.` : ""}`;
      await host.display.syncService
        .setSessionError(id, clear ? undefined : message, {
          force: true,
          epoch,
          ...(clear ? { onlyIfEquals: message } : {}),
        })
        .catch((error) => host.log(String(error)));
    },
    ownedEdge: async (operation, body) => {
      const { postOwnedEdgeResponse } =
        await import("../codex-pilot-cleanup.js");
      const response = await postOwnedEdgeResponse(
        host.siteUrl,
        host.bearer,
        operation,
        body,
        AbortSignal.timeout(10_000),
      );
      const result = (await response.json()) as { status?: string };
      if (
        !response.ok ||
        (result.status !== "recorded" && result.status !== "duplicate")
      )
        throw new Error(`Edge ${operation} did not confirm the request`);
    },
    processLockDirectory: path.join(host.configDir, "execution-processes"),
    projectRoots: async () =>
      (await import("../../projectRoots.js")).enumerateLocalRootsAsync(
        process.env.HOME ?? "",
      ),
    ownedPilot,
    journalDirectory: path.join(host.configDir, "execution-journal"),
    drivers: registry,
    resolveImage: host.resolveImage,
    resolveFile: host.resolveFile,
    onLog: host.log,
    startGate: host.startGate,
  });

  host.log(
    `[fenced-execution] enabled protocol=1 boot=${fencedRuntime.daemonBootId}`,
  );
  void keepStartingFencedRuntime(fencedRuntime, host.log);
  return { ownedPilot, fencedRuntime };
}

export type StartRetry = {
  readonly initialDelayMs: number;
  readonly maxDelayMs: number;
};

const defaultStartRetry: StartRetry = {
  initialDelayMs: 1_000,
  maxDelayMs: 60_000,
};

export async function keepStartingFencedRuntime(
  runtime: Pick<DaemonExecutionRuntime, "start">,
  log: (message: string) => void,
  retry: StartRetry = defaultStartRetry,
): Promise<void> {
  let delay = retry.initialDelayMs;
  for (;;) {
    try {
      await runtime.start();
      return;
    } catch (error) {
      log(
        `[fenced-execution] start failed: ${error instanceof Error ? error.message : String(error)} -- retrying in ${delay}ms`,
      );
    }
    await new Promise<void>((resolve) => setTimeout(resolve, delay).unref());
    delay = Math.min(delay * 2, retry.maxDelayMs);
  }
}

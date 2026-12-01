import * as path from "node:path";
import type { AgentClientId } from "@codecast/agent-clients/agentClients";
import type {
  ExecutionTargetSpec,
  RuntimeConfiguration,
} from "@codecast/agent-clients/executionBinding";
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
import { OWNED_VERSION_TIMEOUT_MS, RuntimeDriverRegistry } from "../driver.js";
import {
  FENCED_TMUX_TAG_NAMES,
  ManagedTmuxRuntimeDriver,
  type FencedTmuxTags,
} from "./managedTmux.js";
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
  tmux: {
    sizeArgs: readonly string[];
    exec: (args: string[]) => Promise<{ stdout: string }>;
    setSessionOption: (
      session: string,
      name: string,
      value: string,
    ) => Promise<void>;
    getSessionOption: (session: string, name: string) => Promise<string | null>;
    typeIntoPane: (target: string, text: string) => Promise<void>;
    injectDelivery: (params: {
      tmuxTarget: string;
      agent: AgentClientId;
      text: string;
    }) => Promise<void>;
    killSessionAndTree: (session: string) => Promise<void>;
  };
  buildTmuxLaunchCommand: (
    target: ExecutionTargetSpec,
    configuration: RuntimeConfiguration,
  ) => string;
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
    display: host.display,
    log: host.log,
  });

  const registry = new RuntimeDriverRegistry();
  registry.register(
    new ManagedTmuxRuntimeDriver({
      io: {
        async createSession({ tmuxSession, cwd }) {
          await host.tmux.exec([
            "new-session",
            "-d",
            ...host.tmux.sizeArgs,
            "-s",
            tmuxSession,
            "-c",
            cwd,
          ]);
        },
        async setSessionOption({ tmuxSession, name, value }) {
          await host.tmux.setSessionOption(tmuxSession, name, value);
        },
        async launchLiteral({ tmuxSession, command }) {
          await host.tmux.typeIntoPane(`${tmuxSession}:0.0`, command);
        },
        async listCandidates({ expectedTmuxSession }) {
          let names: string[];
          try {
            const { stdout } = await host.tmux.exec([
              "list-sessions",
              "-F",
              "#{session_name}",
            ]);
            names = stdout
              .split("\n")
              .map((name) => name.trim())
              .filter(Boolean);
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            if (/no server running|failed to connect to server/i.test(message))
              return [];
            throw error;
          }
          const candidates = [];
          for (const tmuxSession of names) {
            if (
              tmuxSession !== expectedTmuxSession &&
              !tmuxSession.startsWith("cc-f1-")
            )
              continue;
            const tags: Partial<FencedTmuxTags> = {};
            for (const [key, name] of Object.entries(
              FENCED_TMUX_TAG_NAMES,
            ) as Array<[keyof FencedTmuxTags, string]>) {
              const value = await host.tmux.getSessionOption(tmuxSession, name);
              if (value !== null) tags[key] = value;
            }
            candidates.push({
              tmuxSession,
              tmuxTarget: `${tmuxSession}:0.0`,
              alive: true,
              tags,
            });
          }
          return candidates;
        },
        async injectDelivery({ tmuxTarget, agent, delivery }) {
          const text = delivery.input
            .map((item) =>
              item.type === "text" ? item.text : `[Image ${item.path}]`,
            )
            .filter(Boolean)
            .join("\n");
          await host.tmux.injectDelivery({ tmuxTarget, agent, text });
          return { state: "delivered" as const };
        },
        async stopSession(tmuxSession) {
          await host.tmux.killSessionAndTree(tmuxSession);
        },
        async quarantineSession(tmuxSession) {
          await host.tmux.killSessionAndTree(tmuxSession);
        },
      },
      buildLaunch(target, configuration) {
        return {
          command: host.buildTmuxLaunchCommand(target, configuration),
        };
      },
    }),
  );

  if (host.codexAppServer) {
    registerCodexExecutionDriver(registry, ownedPilot, host.codexAppServer);
  }
  if (ownedPilot) registry.register(ownedPilot.driver("claude"));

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

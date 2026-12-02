import { spyOn } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  FENCED_RUNTIME_CAPABILITIES,
  type ReadyBinding,
} from "@codecast/agent-clients/executionBinding";
import {
  STEER_BATON_CAPABILITY,
  type CanonicalEvent,
  type DeliverySettleRequest,
  type PermitsNextResponse,
} from "@codecast/edge-contract";
import type { AccountLifecycleGate } from "../accountLifecycleGate.js";
import type { RetryQueue } from "@codecast/transcript-ingest/retry-queue";
import type { SyncService } from "../syncService.js";
import { DeliveryEchoLedger } from "../deliveryEchoLedger.js";
import { strictStub } from "../test-helpers/strictStub.js";
import { createCodexOwnedPilot } from "./codex-owned-pilot.js";
import type { ExecutionConvexTransport } from "./convexControlPlane.js";
import { FileExecutionOperationJournal } from "./local-journal.js";
import { DaemonExecutionRuntime } from "./runtime-rail.js";
import type { RuntimeStartRequest } from "./types.js";

type Permit = Extract<PermitsNextResponse, { status: "permit" }>;

const conversationId = "claude-conversation";

export type ClaudeVersionFixture =
  | "match"
  | "newer"
  | "mismatch"
  | "missing"
  | "hang"
  | "init-too-old";

export function claudeFixture(
  version: ClaudeVersionFixture = "match",
  accountLifecycleGate?: AccountLifecycleGate,
) {
  const directory = mkdtempSync(join(tmpdir(), "owned-claude-"));
  let fake = join(directory, "claude.ts");
  copyFileSync(
    resolve(import.meta.dir, "../test-helpers/fake-owned-claude.ts"),
    fake,
  );
  chmodSync(fake, 0o700);
  const logs: string[] = [];
  const statuses: string[] = [];
  const registrations: Record<string, unknown>[] = [];
  const events: CanonicalEvent[] = [];
  const settlements: DeliverySettleRequest[] = [];
  const released: string[] = [];
  const queue: Permit[] = [];
  const bound: { conversationId: string; sessionId: string; cwd: string }[] =
    [];
  const displayed: unknown[] = [];
  const cardMessages: unknown[] = [];
  const sessionErrors: string[] = [];
  const echoes = new DeliveryEchoLedger(join(directory, "echoes.sqlite"));
  let boot = "boot";
  let lease = "lease-1";
  let lastSeq = 0;
  let ready: ReadyBinding | undefined;
  const request: RuntimeStartRequest = {
    target: {
      conversationId,
      epoch: 1,
      projectPath: directory,
      requestedAgent: "claude",
      transport: "sdk",
    },
    ownerDeviceId: "device",
    daemonBootId: boot,
    protocolVersion: 1,
    operationId: "start-claude-1",
    requiredCapabilities: [
      ...FENCED_RUNTIME_CAPABILITIES,
      STEER_BATON_CAPABILITY,
    ],
    configuration: { revision: 1 },
    trigger: "start-session",
  };
  const item = (nextDeliverySequence?: number) => ({
    conversationId,
    currentEpoch: 1,
    ...(nextDeliverySequence === undefined ? {} : { nextDeliverySequence }),
    bindings: [
      {
        request: { ...request, daemonBootId: boot },
        state: ready ? "ready" : "requested",
        daemonBootMatch: true,
        binding: ready,
      },
    ],
  });
  let updateWork: ((value: unknown) => void) | undefined;
  const transport: ExecutionConvexTransport = {
    async executionControlQuery() {
      const runnable =
        version === "match" ||
        version === "newer" ||
        version === "init-too-old";
      return {
        work: ready || runnable ? [item()] : [],
        pendingWorktreeRetirements: [],
      };
    },
    subscribeExecutionControlQuery(name, _args, onUpdate) {
      if (name !== "listExecutionWork") return () => {};
      updateWork = onUpdate;
      return () => {
        if (updateWork === onUpdate) updateWork = undefined;
      };
    },
    async executionControlMutation(name, args) {
      if (name === "startExecutionDaemonBoot") return { boot_number: 1 };
      if (name === "registerExecutionDaemonBoot") {
        registrations.push(structuredClone(args));
        return { status: "accepted" };
      }
      if (name === "claimExecutionStart") {
        if (ready) return { state: "ready", binding: ready };
        return {
          state: "claimed",
          operationId: request.operationId,
          recovery: { state: "fresh" },
        };
      }
      if (name === "publishReadyBinding") {
        ready = {
          conversationId,
          epoch: 1,
          requestedAgent: "claude",
          actualAgent: String(args.actual_agent) as "claude",
          transport: String(args.transport) as "sdk",
          handle: String(args.handle),
          runtimeId: String(args.runtime_id),
          ownerDeviceId: "device",
          daemonBootId: boot,
          operationId: String(args.operation_id),
          appliedConfigurationRevision: 1,
          protocolVersion: 1,
          capabilities: [...request.requiredCapabilities],
        };
        return { accepted: true };
      }
      if (name === "publishRuntimeDisposition") return { accepted: true };
      throw new Error(`Unexpected execution mutation ${name}`);
    },
  };
  const network = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (
        input: Parameters<typeof fetch>[0],
        init: Parameters<typeof fetch>[1],
      ) => {
        const operation = new URL(String(input)).pathname.split("/").at(-1);
        const body = JSON.parse(String(init?.body));
        switch (operation) {
          case "hello":
            return Response.json({
              status: "ok",
              version: 1,
              policy: {
                revision: 1,
                heartbeat_interval_ms: 30_000,
                uplink_interval_ms: 30_000,
                limits: {
                  max_batch_events: 32,
                  max_batch_bytes: 100_000,
                  max_blob_bytes: 100_000,
                },
                capabilities: [],
              },
            });
          case "claim":
            return Response.json({
              v: 1,
              status: "granted",
              session: body.session,
              run: 1,
              fencing_token: lease,
              lease_ms: 60_000,
              last_pane_instance: 0,
              last_event_seq: lastSeq,
            });
          case "renew":
            return Response.json({ v: 1, status: "renewed", lease_ms: 60_000 });
          case "permits.next":
            return Response.json(
              queue[0]
                ? { ...queue[0], fencing_token: lease }
                : { v: 1, status: "empty" },
            );
          case "delivery.start": {
            const head = queue[0]!;
            const status = head.state === "new" ? "started" : "already_started";
            head.state = "started";
            return Response.json({ ...head, fencing_token: lease, status });
          }
          case "delivery.settle":
            settlements.push(structuredClone(body));
            if (body.outcome === "applied") queue.shift();
            return Response.json({ v: 1, status: "recorded" });
          case "events.append": {
            const [batch] = body.batches;
            for (const event of batch.events) {
              events.push(structuredClone(event));
              lastSeq = event.seq;
            }
            return Response.json({
              v: 1,
              results: [
                {
                  session: batch.session,
                  status: "appended",
                  through_seq: lastSeq,
                },
              ],
            });
          }
          case "release":
            released.push(body.fencing_token);
            return Response.json({ v: 1, status: "released" });
          default:
            return new Response(null, { status: 404 });
        }
      },
      { preconnect: fetch.preconnect },
    ),
  );
  const syncService = strictStub<SyncService>("syncService", {
    async addMessages({ messages }) {
      cardMessages.push(...structuredClone(messages));
      return { inserted: messages.length, ids: [] };
    },
    async setSessionError(_conversationId, error) {
      if (error) sessionErrors.push(error);
    },
    async updateTitle() {},
    getApiToken: () => "fixture-bearer",
    getClient() {
      return strictStub<ReturnType<SyncService["getClient"]>>("prompts", {
        async query() {
          return { page: [], isDone: true, continueCursor: "" } as never;
        },
        async mutation() {
          return { outcome: "ask", card_id: "approval-card" } as never;
        },
      });
    },
  });
  const runtimes: DaemonExecutionRuntime[] = [];
  function launch(bootId: string) {
    const pilot = createCodexOwnedPilot({
      siteUrl: "https://claude.invalid",
      accountLifecycleGate,
      bearer: "fixture-bearer",
      command: () => ["/usr/bin/false"],
      permissions: () => ({
        sandbox: "read-only",
        approvalPolicy: "on-request",
      }),
      instructions: async () => undefined,
      claude: {
        account: () => ({ agent: "claude", env: {} }),
        binary: () =>
          version === "missing" ? join(directory, "no-such-claude") : fake,
        spawnPrefix: () =>
          version === "missing"
            ? []
            : [
                "/usr/bin/env",
                `FAKE_CLAUDE_DIR=${directory}`,
                ...(version === "hang" ? ["FAKE_CLAUDE_VERSION_HANG=1"] : []),
                ...(version === "mismatch"
                  ? ["FAKE_CLAUDE_VERSION=2.1.318"]
                  : []),
                ...(version === "newer" ? ["FAKE_CLAUDE_VERSION=2.1.326"] : []),
                ...(version === "init-too-old"
                  ? [
                      "FAKE_CLAUDE_VERSION=2.1.326",
                      "FAKE_CLAUDE_INIT_VERSION=2.1.318",
                    ]
                  : []),
                process.execPath,
              ],
        launchArgs: () => ["--permission-mode", "default"],
        projectsDirs: () => [join(directory, "projects")],
        checkpointDir: () => join(directory, "checkpoints"),
        versionTimeoutMs: 1_000,
        expectEcho: (delivery) => echoes.expect(delivery),
        bindTranscript: async (conversationId, sessionId, cwd) => {
          bound.push({ conversationId, sessionId, cwd });
        },
      },
      display: {
        syncService,
        retryQueue: strictStub<RetryQueue>("retryQueue"),
        conversationCache: {},
        mapCodexAppServerThreadStatusToAgentStatus: (status) => {
          if (status?.type === "active") return "working";
          if (status?.type === "idle") return "idle";
          if (status?.type === "systemError") return "stopped";
          return null;
        },
        sendAgentStatus: (_sync, _conversation, _runtime, status) =>
          statuses.push(status),
        trackTmuxSpawns: async () => {},
        syncMessagesBatch: async (messages) => {
          displayed.push(...messages);
        },
      },
      log: (message) => logs.push(message),
    })!;
    const runtime = new DaemonExecutionRuntime({
      transport,
      ownerDeviceId: "device",
      daemonBootId: bootId,
      drivers: [pilot.driver("claude")],
      ownedPilot: pilot,
      journal: new FileExecutionOperationJournal(join(directory, "journal")),
      onLog: (message) => logs.push(message),
    });
    runtimes.push(runtime);
    return { pilot, runtime };
  }
  const launches = () =>
    existsSync(join(directory, "launches"))
      ? readFileSync(join(directory, "launches"), "utf8")
          .split("\n")
          .filter(Boolean)
          .map(
            (line) =>
              JSON.parse(line) as {
                mode: string;
                sessionId: string;
                pid: number;
              },
          )
      : [];
  const writes = () =>
    existsSync(join(directory, "writes"))
      ? readFileSync(join(directory, "writes"), "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  return {
    sessionErrors,
    cardMessages,
    responses: () =>
      existsSync(join(directory, "responses"))
        ? readFileSync(join(directory, "responses"), "utf8")
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [],
    interrupts: () =>
      existsSync(join(directory, "interrupts"))
        ? readFileSync(join(directory, "interrupts"), "utf8")
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [],
    echoes,
    bound,
    displayed,
    transcript: (sessionId: string) =>
      readFileSync(
        join(directory, "projects", "fixture-project", `${sessionId}.jsonl`),
        "utf8",
      ),
    conversationId,
    request,
    logs,
    statuses,
    registrations,
    events,
    settlements,
    released,
    launches,
    writes,
    launch,
    item,
    publishWork: (work: readonly ReturnType<typeof item>[]) =>
      updateWork?.({ work, pendingWorktreeRetirements: [] }),
    binding: () => ready,
    downgrade() {
      const replacement = join(directory, "replacement-claude.ts");
      copyFileSync(fake, replacement);
      chmodSync(replacement, 0o700);
      fake = replacement;
      version = "mismatch";
    },
    restartBoot(bootId: string) {
      boot = bootId;
      lease = `lease-${bootId}`;
      if (ready) ready = { ...ready, daemonBootId: bootId };
    },
    enqueue(id: number, text: string) {
      queue.push({
        status: "permit",
        v: 1,
        session: conversationId,
        run: 1,
        fencing_token: lease,
        attempt_id: `attempt-${id}`,
        delivery_id: `delivery-${id}`,
        seq: id,
        intent: "queue",
        sender: { kind: "person", id: "owner" },
        state: "new",
        input: [{ type: "text", text }],
      });
    },
    async dispose() {
      try {
        await Promise.all(runtimes.map((runtime) => runtime.stop()));
      } finally {
        echoes.close();
        network.mockRestore();
        rmSync(directory, { recursive: true, force: true });
      }
    },
  };
}

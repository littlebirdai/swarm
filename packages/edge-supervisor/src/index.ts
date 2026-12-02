import { freemem, totalmem } from "node:os";
import { EDGE_PROTOCOL_VERSION } from "@codecast/edge-contract";
import { makeFacade } from "@codecast/effect-kit/effect";
import * as Effect from "effect/Effect";
import type {
  MemoryBrakeSample,
  StartDecision,
  StartRequest,
} from "@codecast/machines/memory-brake";
import { Machine, MachineLive, type MachineOptions } from "./machine";
import { sharedBusLayer, type SupervisorBusHandle } from "./shared-bus";

export type {
  BusMessage,
  BusMessageKind,
  BusMessageOf,
  DeliveryReceipt,
  EdgeBlobResult,
  EdgeBusResult,
  IngestTranscriptSource,
  ProviderDeliverInput,
  ProviderDeliverOutcome,
  ProviderRecoverOutcome,
  TranscriptUplinkFailure,
  TranscriptUplinkSubmission,
} from "./bus-types";
export type { EdgeBlobFetcher } from "./edge-link-bus";
export type { HandlerLimits } from "./handler-pool";
export type {
  HeartbeatBatchSender,
  HeartbeatFlushHost,
  HeartbeatLogEntry,
  HeartbeatSessionPayload,
} from "./heartbeat-flush";
export type { MachineOptions, SupervisionLimits } from "./machine";
export type { RestartLimit } from "./service-supervision";
export { openSupervisorBus, type SupervisorBusHandle } from "./shared-bus";
export type {
  MemoryBrakeSample,
  StartDecision,
  StartRequest,
} from "@codecast/machines/memory-brake";
export {
  DEFAULT_WORKER_POOL_CONFIG,
  startWorkerPool,
  WorkerPoolClientError,
  type PoolJob,
  type PoolStatus,
  type WorkerPoolConfig,
  type WorkerPoolFacade,
  type WorkerPoolFailureReason,
  type WorkerPoolOptions,
  type WorkerPoolState,
  type WorkerPoolSubmitInput,
  type WorkerPoolSubmitResult,
  type WorkerSlotState,
  type WorkerSlotStatus,
  type WorkerThreadCallbacks,
  type WorkerThreadFactory,
  type WorkerThreadHandle,
} from "./worker-pool-facade";

export type MachineConnection = {
  siteUrl: string;
  bearer: string;
  machine: string;
  boot: string;
  liveAgents: number;
  local: boolean;
};

export interface MachineSupervisor {
  connect(connection: MachineConnection, signal?: AbortSignal): Promise<void>;
  ensureSessionHeartbeat(
    sessionId: string,
    source?: "transcript",
  ): Promise<void>;
  stopSessionHeartbeat(sessionId: string | undefined): Promise<void>;
  flushHeartbeats(): Promise<void>;
  memoryParkingBudget(): Promise<number | undefined>;
  armWatchdog(): Promise<void>;
  observeHostMemory(sample: MemoryBrakeSample): Promise<void>;
  decideStart(request: StartRequest): Promise<StartDecision>;
  close(): Promise<void>;
}

export async function startMachine(
  options: MachineOptions & { readonly bus: SupervisorBusHandle },
  signal?: AbortSignal,
): Promise<MachineSupervisor> {
  const { bus, ...machineOptions } = options;
  const facade = makeFacade(
    MachineLive(machineOptions, { bus: sharedBusLayer(bus) }),
  );
  try {
    await facade.run(Effect.asVoid(Machine), signal);
  } catch (error) {
    await facade.dispose();
    throw error;
  }
  const lifetime = new AbortController();
  let closing: Promise<void> | undefined;
  let membershipChain: Promise<void> = Promise.resolve();
  const serializeMembership = (fn: () => Promise<void>): Promise<void> => {
    const next = membershipChain.then(fn, fn);
    membershipChain = next.catch(() => {});
    return next;
  };
  const runSignal = (callerSignal?: AbortSignal) =>
    callerSignal
      ? AbortSignal.any([callerSignal, lifetime.signal])
      : lifetime.signal;
  return {
    connect: ({ siteUrl, bearer, machine, boot, liveAgents, local }, signal) =>
      facade.run(
        Effect.flatMap(Machine, (service) =>
          service.connect({
            siteUrl,
            bearer,
            hello: {
              machine,
              boot,
              versions: [EDGE_PROTOCOL_VERSION],
              capabilities: ["heartbeat"],
              providers: [],
              runtimes: local ? [{ host: "laptop", isolation: "none" }] : [],
              capacity: {
                memory_total_bytes: totalmem(),
                memory_available_bytes: freemem(),
                live_agents: liveAgents,
              },
            },
          }),
        ),
        runSignal(signal),
      ),
    ensureSessionHeartbeat: (sessionId, source) =>
      serializeMembership(() =>
        facade.run(
          Effect.flatMap(Machine, (service) =>
            service.ensureSessionHeartbeat(sessionId, source),
          ),
          lifetime.signal,
        ),
      ),
    stopSessionHeartbeat: (sessionId) =>
      serializeMembership(() =>
        facade.run(
          Effect.flatMap(Machine, (service) =>
            service.stopSessionHeartbeat(sessionId),
          ),
          lifetime.signal,
        ),
      ),
    flushHeartbeats: () =>
      facade.run(
        Effect.flatMap(Machine, (service) => service.flushHeartbeats()),
        lifetime.signal,
      ),
    memoryParkingBudget: () =>
      facade.run(
        Effect.flatMap(Machine, (service) => service.memoryParkingBudget()),
        lifetime.signal,
      ),
    armWatchdog: () =>
      facade.run(
        Effect.flatMap(Machine, (service) => service.armWatchdog()),
        lifetime.signal,
      ),
    observeHostMemory: (sample) =>
      facade.run(
        Effect.flatMap(Machine, (service) => service.observeHostMemory(sample)),
        lifetime.signal,
      ),
    decideStart: (request) =>
      facade.run(
        Effect.flatMap(Machine, (service) => service.decideStart(request)),
        lifetime.signal,
      ),
    close: () => {
      lifetime.abort();
      return (closing ??= facade.dispose());
    },
  };
}

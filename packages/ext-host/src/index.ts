import { makeFacade } from "@codecast/effect-kit/effect";
import * as Effect from "effect/Effect";
import {
  HostClosedError,
  HostInvokeError,
  HostRefusedError,
  HostSupervisor,
  HostUnknownExtensionError,
} from "./effect";
import type { HostGrant } from "./host-capabilities";
import type { HostExtensionPhase } from "./host-state";
import type {
  HostExtensionSnapshot,
  HostExtensionSpec,
  HostSupervisorOptions,
} from "./supervisor";

export type { HostGrant } from "./host-capabilities";
export type { CrashLoopPolicy, HostExtensionPhase } from "./host-state";
export {
  DEFAULT_HOST_LIMITS,
  type HostAdapters,
  type HostCodecastCall,
  type HostExtensionSnapshot,
  type HostExtensionSpec,
  type HostFetch,
  type HostLimits,
  type HostSupervisorOptions,
} from "./supervisor";

export type ExtHostErrorReason =
  | "refused"
  | "unknown_extension"
  | "invoke_failed"
  | "closed";

export class ExtHostError extends Error {
  readonly reason: ExtHostErrorReason;
  readonly extensionId?: string;
  readonly phase?: HostExtensionPhase;
  constructor(
    reason: ExtHostErrorReason,
    message: string,
    detail: { extensionId?: string; phase?: HostExtensionPhase } = {},
  ) {
    super(message);
    this.name = "ExtHostError";
    this.reason = reason;
    this.extensionId = detail.extensionId;
    this.phase = detail.phase;
  }
}

function toClientError(error: unknown): unknown {
  if (error instanceof HostClosedError)
    return new ExtHostError("closed", "Extension host is closed", {
      extensionId: error.extensionId,
    });
  if (error instanceof HostRefusedError)
    return new ExtHostError("refused", error.reason, {
      extensionId: error.extensionId,
      phase: error.phase,
    });
  if (error instanceof HostUnknownExtensionError)
    return new ExtHostError(
      "unknown_extension",
      `Unknown extension ${error.extensionId}`,
      {
        extensionId: error.extensionId,
      },
    );
  if (error instanceof HostInvokeError)
    return new ExtHostError("invoke_failed", error.reason, {
      extensionId: error.extensionId,
    });
  return error;
}

export interface ExtHostClient {
  install(
    spec: HostExtensionSpec,
    signal?: AbortSignal,
  ): Promise<HostExtensionSnapshot>;
  start(id: string, signal?: AbortSignal): Promise<HostExtensionSnapshot>;
  invoke(
    id: string,
    name: string,
    payload?: unknown,
    signal?: AbortSignal,
  ): Promise<unknown>;
  stop(id: string, signal?: AbortSignal): Promise<HostExtensionSnapshot>;
  revoke(id: string, signal?: AbortSignal): Promise<HostExtensionSnapshot>;
  uninstall(id: string, signal?: AbortSignal): Promise<HostExtensionSnapshot>;
  updateGrants(
    id: string,
    grant: HostGrant,
    signal?: AbortSignal,
  ): Promise<HostExtensionSnapshot>;
  status(id: string, signal?: AbortSignal): Promise<HostExtensionSnapshot>;
  waitFor(
    id: string,
    phases: readonly HostExtensionPhase[],
    signal?: AbortSignal,
  ): Promise<HostExtensionSnapshot>;
  close(): Promise<void>;
}

export function startExtHost(options: HostSupervisorOptions): ExtHostClient {
  const facade = makeFacade(HostSupervisor.layer(options));
  let closed = false;
  const inflight = new Set<Promise<unknown>>();
  const call = async <A>(
    use: (service: HostSupervisor["Service"]) => Effect.Effect<A, unknown>,
    signal?: AbortSignal,
  ): Promise<A> => {
    if (closed) throw new ExtHostError("closed", "Extension host is closed");
    const running = facade.run(Effect.flatMap(HostSupervisor, use), signal);
    inflight.add(running);
    try {
      return await running;
    } catch (error) {
      throw toClientError(error);
    } finally {
      inflight.delete(running);
    }
  };
  return {
    install: (spec, signal) => call((host) => host.install(spec), signal),
    start: (id, signal) => call((host) => host.start(id), signal),
    invoke: (id, name, payload, signal) =>
      call((host) => host.invoke(id, name, payload), signal),
    stop: (id, signal) => call((host) => host.stop(id), signal),
    revoke: (id, signal) => call((host) => host.revoke(id), signal),
    uninstall: (id, signal) => call((host) => host.uninstall(id), signal),
    updateGrants: (id, grant, signal) =>
      call((host) => host.updateGrants(id, grant), signal),
    status: (id, signal) => call((host) => host.status(id), signal),
    waitFor: (id, phases, signal) =>
      call((host) => host.waitFor(id, phases), signal),
    close: async () => {
      if (closed) return;
      closed = true;
      await facade.run(
        Effect.flatMap(HostSupervisor, (host) => host.shutdown()),
      );
      await Promise.allSettled([...inflight]);
      await facade.dispose();
    },
  };
}

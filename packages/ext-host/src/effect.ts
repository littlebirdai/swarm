import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { HostGrant } from "./host-capabilities";
import type { HostExtensionPhase } from "./host-state";
import {
  createHostSupervisor,
  HostClosedError,
  HostInvokeError,
  HostRefusedError,
  HostUnknownExtensionError,
  type HostExtensionSnapshot,
  type HostExtensionSpec,
  type HostSupervisorCore,
  type HostSupervisorError,
  type HostSupervisorOptions,
} from "./supervisor";

export {
  canonicalPath,
  checkExec,
  checkFs,
  checkHostNet,
  checkProvider,
  scrubHostEnv,
  unrestrictedHonored,
  type HostCheck,
  type HostGrant,
} from "./host-capabilities";
export {
  DEFAULT_CRASH_LOOP,
  HOST_EXTENSION_EVENT_TYPES,
  HOST_EXTENSION_PHASES,
  hostProcessExpected,
  initialHostExtension,
  transitionHostExtension,
  type CrashLoopPolicy,
  type HostExtensionEvent,
  type HostExtensionEventType,
  type HostExtensionPhase,
  type HostExtensionState,
  type HostTransition,
} from "./host-state";
export {
  DEFAULT_HOST_LIMITS,
  hostSpawnSpec,
  HostClosedError,
  HostInvokeError,
  HostRefusedError,
  HostUnknownExtensionError,
  type HostAdapters,
  type HostCodecastCall,
  type HostExtensionSnapshot,
  type HostExtensionSpec,
  type HostFetch,
  type HostLimits,
  type HostSupervisorError,
  type HostSupervisorOptions,
} from "./supervisor";

function isHostError(error: unknown): error is HostSupervisorError {
  return (
    error instanceof HostRefusedError ||
    error instanceof HostUnknownExtensionError ||
    error instanceof HostInvokeError ||
    error instanceof HostClosedError
  );
}

function attempt<A>(
  body: (signal: AbortSignal) => A | Promise<A>,
): Effect.Effect<A, HostSupervisorError> {
  return Effect.callback<A, HostSupervisorError>((resume, signal) => {
    const settle = (error: unknown) =>
      resume(isHostError(error) ? Effect.fail(error) : Effect.die(error));
    let out: A | Promise<A>;
    try {
      out = body(signal);
    } catch (error) {
      settle(error);
      return;
    }
    Promise.resolve(out).then((value) => resume(Effect.succeed(value)), settle);
  });
}

type HostEffect<A> = Effect.Effect<A, HostSupervisorError>;

export class HostSupervisor extends Context.Service<
  HostSupervisor,
  {
    install(spec: HostExtensionSpec): HostEffect<HostExtensionSnapshot>;
    start(id: string): HostEffect<HostExtensionSnapshot>;
    invoke(id: string, name: string, payload?: unknown): HostEffect<unknown>;
    stop(id: string): HostEffect<HostExtensionSnapshot>;
    revoke(id: string): HostEffect<HostExtensionSnapshot>;
    uninstall(id: string): HostEffect<HostExtensionSnapshot>;
    updateGrants(
      id: string,
      grant: HostGrant,
    ): HostEffect<HostExtensionSnapshot>;
    status(id: string): HostEffect<HostExtensionSnapshot>;
    waitFor(
      id: string,
      phases: readonly HostExtensionPhase[],
    ): HostEffect<HostExtensionSnapshot>;
    shutdown(): Effect.Effect<void>;
  }
>()("@codecast/ext-host/HostSupervisor") {
  static layer(options: HostSupervisorOptions) {
    return Layer.effect(
      HostSupervisor,
      Effect.gen(function* () {
        const core: HostSupervisorCore = yield* Effect.acquireRelease(
          Effect.sync(() => createHostSupervisor(options)),
          (supervisor) => Effect.sync(() => supervisor.close()),
        );
        return HostSupervisor.of({
          install: Effect.fn("HostSupervisor.install")(
            (spec: HostExtensionSpec) => attempt(() => core.install(spec)),
          ),
          start: Effect.fn("HostSupervisor.start")((id: string) =>
            attempt((signal) => core.start(id, signal)),
          ),
          invoke: Effect.fn("HostSupervisor.invoke")(
            (id: string, name: string, payload?: unknown) =>
              attempt((signal) => core.invoke(id, name, payload, signal)),
          ),
          stop: Effect.fn("HostSupervisor.stop")((id: string) =>
            attempt((signal) => core.stop(id, signal)),
          ),
          revoke: Effect.fn("HostSupervisor.revoke")((id: string) =>
            attempt(() => core.revoke(id)),
          ),
          uninstall: Effect.fn("HostSupervisor.uninstall")((id: string) =>
            attempt(() => core.uninstall(id)),
          ),
          updateGrants: Effect.fn("HostSupervisor.updateGrants")(
            (id: string, grant: HostGrant) =>
              attempt(() => core.updateGrants(id, grant)),
          ),
          status: Effect.fn("HostSupervisor.status")((id: string) =>
            attempt(() => core.status(id)),
          ),
          waitFor: Effect.fn("HostSupervisor.waitFor")(
            (id: string, phases: readonly HostExtensionPhase[]) =>
              attempt((signal) => core.waitFor(id, phases, signal)),
          ),
          shutdown: Effect.fn("HostSupervisor.shutdown")(function* () {
            core.close();
          }),
        });
      }),
    );
  }
}

import { makeFacade } from "@codecast/effect-kit/effect";
import type {
  CloseOutcome,
  OpenOutcome,
  ProviderEvent,
  ProviderEventIterator,
  ResumeSpec,
  StartSpec,
} from "@codecast/provider-contract";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type {
  ProviderAdapterClient,
  ProviderObservedSession,
  ProviderOwnedSession,
} from "./index";
import type { TranscriptObserveSpec } from "./transcript-source";
import { ProviderAdapter, providerAdapterLayer } from "./effect";
import {
  closed as closedOutcome,
  providerOffer,
  type ProviderAdapterOptions,
} from "./options";

class FacadeScope extends Context.Service<FacadeScope, Scope.Scope>()(
  "@codecast/provider-adapter/FacadeScope",
) {}

const facadeScopeLayer = Layer.effect(FacadeScope, Effect.scope);

export function createEffectAdapter(
  options: ProviderAdapterOptions,
): ProviderAdapterClient {
  const facade = makeFacade(
    Layer.merge(providerAdapterLayer(options), facadeScopeLayer),
  );

  let disposing: Promise<void> | undefined;

  const done: IteratorResult<ProviderEvent, undefined> = {
    done: true,
    value: undefined,
  };

  function providerEvents<E>(
    stream: Stream.Stream<ProviderEvent, E>,
    stopped: () => boolean,
    unsubscribe: () => Promise<void>,
  ) {
    const iterable = Stream.toAsyncIterable(stream);
    let claimed = false;
    return {
      [Symbol.asyncIterator](): ProviderEventIterator {
        const iterator = iterable[Symbol.asyncIterator]();
        let returned = claimed;
        claimed = true;
        const ended = () => stopped() || returned || disposing !== undefined;
        let waiting:
          | Promise<IteratorResult<ProviderEvent, undefined>>
          | undefined;
        return {
          next() {
            if (ended()) return Promise.resolve(done);
            const pull = async () => {
              if (ended()) return done;
              try {
                const result = await iterator.next();
                return result.done || ended()
                  ? done
                  : { done: false as const, value: result.value };
              } catch (error) {
                if (ended()) return done;
                throw error;
              }
            };
            const next = waiting ? waiting.then(pull, pull) : pull();
            waiting = next;
            void next.then(
              () => {
                if (waiting === next) waiting = undefined;
              },
              () => {
                if (waiting === next) waiting = undefined;
              },
            );
            return next;
          },
          async return() {
            if (!returned) {
              returned = true;
              try {
                await iterator.return?.();
              } finally {
                if (!disposing) await unsubscribe();
              }
            }
            return done;
          },
        };
      },
    };
  }

  function closer(effect: Effect.Effect<CloseOutcome>) {
    let closing: Promise<CloseOutcome> | undefined;
    return () => {
      if (closing) return closing;
      const result = disposing
        ? disposing.then(
            () => Effect.runPromise(effect),
            () => Effect.runPromise(effect),
          )
        : facade.run(effect);
      closing = result;
      void result.then(
        (outcome) => {
          if (outcome.status !== "closed") closing = undefined;
        },
        () => {
          closing = undefined;
        },
      );
      return result;
    };
  }

  async function observe(
    spec: TranscriptObserveSpec,
    signal?: AbortSignal,
  ): Promise<OpenOutcome<ProviderObservedSession>> {
    if (disposing) throw new Error("Provider adapter is disposed");
    return facade.run(
      Effect.gen(function* () {
        const adapter = yield* ProviderAdapter;
        const scope = yield* FacadeScope;
        const result = yield* adapter.observe(spec).pipe(Scope.provide(scope));
        if (result.status !== "opened") return result;
        const observed = result.session;
        let closed = false;
        const close = closer(observed.close);
        const unavailable = () => closed || disposing !== undefined;
        return {
          status: "opened",
          session: {
            mode: observed.mode,
            getCheckpoint: observed.getCheckpoint,
            checkpointAt: observed.checkpointAt,
            events: providerEvents(
              observed.events,
              () => closed,
              () => facade.run(observed.unsubscribe),
            ),
            steer: (request, signal) =>
              unavailable()
                ? Promise.resolve(closedOutcome)
                : facade.run(observed.steer(request), signal),
            interrupt: (request) =>
              unavailable()
                ? Promise.resolve(closedOutcome)
                : facade.run(observed.interrupt(request)),
            answer: (request) =>
              unavailable()
                ? Promise.resolve(closedOutcome)
                : facade.run(observed.answer(request)),
            close: () => {
              closed = true;
              return close();
            },
          },
        } as const;
      }),
      signal,
    );
  }

  async function open(
    spec: StartSpec | ResumeSpec,
    signal?: AbortSignal,
  ): Promise<OpenOutcome<ProviderOwnedSession>> {
    if (disposing) throw new Error("Provider adapter is disposed");
    return facade.run(
      Effect.gen(function* () {
        const adapter = yield* ProviderAdapter;
        const scope = yield* FacadeScope;
        const result = yield* adapter.own(spec).pipe(Scope.provide(scope));
        if (result.status !== "opened") return result;
        const owned = result.session;
        let closed = false;
        const close = closer(owned.close);
        return {
          status: "opened",
          session: {
            mode: owned.mode,
            getCheckpoint: owned.getCheckpoint,
            ...("getProcessId" in owned && {
              getProcessId: owned.getProcessId,
            }),
            getUnknownPayloadCount: owned.getUnknownPayloadCount,
            ...("getPendingPrompts" in owned && {
              getPendingPrompts: owned.getPendingPrompts,
            }),
            ...("checkLiveness" in owned && {
              checkLiveness: (signal?: AbortSignal) =>
                closed || disposing
                  ? Promise.resolve(false)
                  : facade.run(owned.checkLiveness(), signal),
            }),
            terminate: owned.terminate,
            ...("processGone" in owned && { processGone: owned.processGone }),
            recoveredReceipts: owned.recoveredReceipts,
            events: providerEvents(
              owned.events,
              () => closed,
              () => facade.run(owned.unsubscribe),
            ),
            steer: (request, signal) =>
              closed || disposing
                ? Promise.resolve(closedOutcome)
                : facade.run(owned.steer(request), signal),
            interrupt: (request, signal) =>
              closed || disposing
                ? Promise.resolve(closedOutcome)
                : facade.run(owned.interrupt(request), signal),
            answer: (request, signal) =>
              closed || disposing
                ? Promise.resolve(closedOutcome)
                : facade.run(owned.answer(request), signal),
            close: () => {
              closed = true;
              return close();
            },
          },
        } as const;
      }),
      signal,
    );
  }

  return {
    provider: providerOffer(options),
    observe,
    start: (
      { session, run, afterSeq, cwd, fencing_token, options, turnFloor },
      signal,
    ) =>
      open(
        { session, run, afterSeq, cwd, fencing_token, options, turnFloor },
        signal,
      ),
    resume: open,
    dispose: () => (disposing ??= facade.dispose()),
  };
}

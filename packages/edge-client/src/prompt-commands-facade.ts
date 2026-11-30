import { makeFacade } from "@codecast/effect-kit/effect";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { EdgeClient, PromptCommandPump } from "./effect";
import type {
  EdgeClientOptions,
  PromptCommandPumpFacade,
  PromptCommandPumpOptions,
} from "./types";

export function createPromptCommandPump(
  options: PromptCommandPumpOptions &
    Pick<EdgeClientOptions, "transport" | "attemptTimeoutMs" | "callTimeoutMs">,
): PromptCommandPumpFacade {
  const { transport, attemptTimeoutMs, callTimeoutMs, ...pumpOptions } =
    options;
  const layer = PromptCommandPump.layer(pumpOptions).pipe(
    Layer.provide(
      EdgeClient.layer({ transport, attemptTimeoutMs, callTimeoutMs }),
    ),
  );
  const facade = makeFacade(layer);
  let closed = false;
  let closing: Promise<void> | undefined;

  return {
    drainOnce: (signal) =>
      closed
        ? Promise.resolve({ processed: 0 })
        : facade.run(
            Effect.flatMap(PromptCommandPump, (pump) => pump.drainOnce()),
            signal,
          ),
    wake: () => {
      if (closed) return;
      void facade
        .run(Effect.flatMap(PromptCommandPump, (pump) => pump.wake()))
        .catch(() => {});
    },
    notifyPromptState: (hasOpen) => {
      if (closed) return;
      void facade
        .run(
          Effect.flatMap(PromptCommandPump, (pump) =>
            pump.notifyPromptState(hasOpen),
          ),
        )
        .catch(() => {});
    },
    close: () => {
      closed = true;
      return (closing ??= facade.dispose());
    },
  };
}

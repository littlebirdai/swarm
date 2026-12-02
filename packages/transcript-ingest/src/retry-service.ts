import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  RetryQueue,
  type RetryOperation,
  type RetryQueueConfig,
} from "./retry-queue";

export type TranscriptRetryOptions = {
  readonly queue: RetryQueueConfig;
  readonly execute: (op: RetryOperation) => Promise<boolean>;
};

export class TranscriptRetry extends Context.Service<
  TranscriptRetry,
  { readonly queue: RetryQueue }
>()("@codecast/transcript-ingest/TranscriptRetry") {
  static layer(options: TranscriptRetryOptions) {
    return Layer.effect(
      TranscriptRetry,
      Effect.gen(function* () {
        const queue = yield* Effect.acquireRelease(
          Effect.sync(() => new RetryQueue(options.queue)),
          (queue) =>
            Effect.sync(() => {
              queue.stop();
              queue.persistNow({ sync: true });
            }),
        );
        queue.setExecutor(options.execute);
        return TranscriptRetry.of({ queue });
      }),
    );
  }
}

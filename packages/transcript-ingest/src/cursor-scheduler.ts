import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Scope from "effect/Scope";
import type { CursorTranscriptEventLike } from "./types";

export const MAX_PENDING_CURSOR_EVENTS = 1024;

export function makeCursorEventScheduler(deps: {
  readonly scope: Scope.Scope;
  readonly maxActive: number;
  readonly timeoutMs: number;
  readonly run: (event: CursorTranscriptEventLike) => Promise<void>;
  readonly log: (message: string) => void;
}) {
  const active = new Set<string>();
  const pending = new Map<string, CursorTranscriptEventLike>();

  const hold = (event: CursorTranscriptEventLike) => {
    if (pending.has(event.filePath)) {
      pending.set(event.filePath, event);
      return;
    }
    if (pending.size >= MAX_PENDING_CURSOR_EVENTS) {
      deps.log(
        `Transcript ingest dropped Cursor event ${event.filePath}: too many pending events`,
      );
      return;
    }
    pending.set(event.filePath, event);
  };

  const startNext: Effect.Effect<void> = Effect.gen(function* () {
    for (const [filePath, event] of [...pending]) {
      if (active.size >= deps.maxActive) return;
      if (active.has(filePath)) continue;
      pending.delete(filePath);
      yield* start(event);
    }
  });

  const start = (event: CursorTranscriptEventLike): Effect.Effect<void> =>
    Effect.suspend(() => {
      active.add(event.filePath);
      return Effect.forkIn(
        Effect.tryPromise({
          try: () => deps.run(event),
          catch: (error) => error,
        }).pipe(
          Effect.catch(() => Effect.void),
          Effect.timeoutOrElse({
            duration: deps.timeoutMs,
            orElse: () =>
              Effect.sync(() => {
                if (!pending.has(event.filePath)) hold(event);
              }),
          }),
          Effect.onExit((exit) =>
            Effect.suspend(() => {
              active.delete(event.filePath);
              return Exit.hasInterrupts(exit) ? Effect.void : startNext;
            }),
          ),
        ),
        deps.scope,
        { startImmediately: true },
      ).pipe(Effect.asVoid);
    });

  const enqueue = (event: CursorTranscriptEventLike): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (active.has(event.filePath) || active.size >= deps.maxActive) {
        hold(event);
        return Effect.void;
      }
      return start(event);
    });

  return { enqueue };
}

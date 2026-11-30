import type {
  TranscriptIngestFacade,
  TranscriptWatcherHandoffHost,
} from "@codecast/transcript-ingest";
import { settleWithin } from "./daemon-boot-stop.js";

const STOP_START_WAIT_MS = 5_000;

export type TranscriptIngestLifecycleDeps = {
  load: (host: TranscriptWatcherHandoffHost) => Promise<TranscriptIngestFacade>;
  drainLegacy: () => void;
  heartbeat: () => Promise<void>;
  intervalMs: number;
  log: (message: string) => void;
  logError: (message: string, error: Error) => void;
  stopStartWaitMs?: number;
};

export type TranscriptIngestLifecycle = {
  readonly service: TranscriptIngestFacade | undefined;
  tick(): void;
  start(
    host: TranscriptWatcherHandoffHost,
  ): Promise<TranscriptIngestFacade | undefined>;
  stop(): Promise<void>;
};

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export function startTranscriptIngestLifecycle(
  deps: TranscriptIngestLifecycleDeps,
): TranscriptIngestLifecycle {
  let service: TranscriptIngestFacade | undefined;
  let starting: Promise<TranscriptIngestFacade | undefined> | undefined;
  let stopped = false;
  const stopStartWaitMs = deps.stopStartWaitMs ?? STOP_START_WAIT_MS;

  const tick = () => {
    if (service)
      service
        .drain()
        .catch((error) =>
          deps.logError("Transcript ingest drain failed", asError(error)),
        );
    else deps.drainLegacy();
    deps.heartbeat().catch(() => {});
  };
  const interval = setInterval(tick, deps.intervalMs);

  const dispose = async (target: TranscriptIngestFacade) => {
    try {
      await target.dispose();
    } catch (error) {
      deps.log(`Transcript ingest dispose failed: ${asError(error).message}`);
    }
  };

  return {
    get service() {
      return service;
    },
    tick,
    start(host) {
      if (stopped) return Promise.resolve(undefined);
      if (starting) return starting;
      const run = (async () => {
        let loaded: TranscriptIngestFacade;
        try {
          loaded = await deps.load(host);
        } catch (error) {
          deps.logError(
            "Transcript ingest service failed to start; watcher handoff is off",
            asError(error),
          );
          return undefined;
        }
        if (stopped) {
          await dispose(loaded);
          return undefined;
        }
        service = loaded;
        return service;
      })().finally(() => {
        if (starting === run) starting = undefined;
      });
      starting = run;
      return run;
    },
    async stop() {
      stopped = true;
      clearInterval(interval);
      const pending = starting;
      const stopping = service;
      service = undefined;
      if (stopping) await dispose(stopping);
      else if (pending && !(await settleWithin(pending, stopStartWaitMs)))
        deps.log(
          `Transcript ingest start did not settle within ${stopStartWaitMs}ms of stop`,
        );
    },
  };
}

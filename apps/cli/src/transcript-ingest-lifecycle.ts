import type {
  TranscriptIngestFacade,
  TranscriptWatcherHandoffHost,
} from "@codecast/transcript-ingest";

export type TranscriptIngestLifecycleDeps = {
  load: (host: TranscriptWatcherHandoffHost) => Promise<TranscriptIngestFacade>;
  drainLegacy: () => void;
  heartbeat: () => Promise<void>;
  intervalMs: number;
  log: (message: string) => void;
  logError: (message: string, error: Error) => void;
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
  let stopped = false;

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
    async start(host) {
      let loaded: TranscriptIngestFacade;
      try {
        loaded = await deps.load(host);
      } catch (error) {
        deps.logError(
          "Transcript ingest service failed to start; watcher handoff is off and transcript writes stay on the legacy path",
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
    },
    async stop() {
      stopped = true;
      clearInterval(interval);
      const stopping = service;
      service = undefined;
      if (stopping) await dispose(stopping);
    },
  };
}

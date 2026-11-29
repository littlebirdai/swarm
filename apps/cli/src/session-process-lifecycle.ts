import type {
  SessionProcessFacade,
  SessionProcessHost,
} from "@codecast/session-process";

export type SessionProcessLifecycleDeps = {
  load: (host: SessionProcessHost) => Promise<SessionProcessFacade>;
  log: (message: string) => void;
  logError: (message: string, error: Error) => void;
};

export type SessionProcessLifecycle = {
  readonly service: SessionProcessFacade | undefined;
  start(host: SessionProcessHost): Promise<SessionProcessFacade | undefined>;
  ensure(
    createHost: () => Promise<SessionProcessHost> | SessionProcessHost,
  ): Promise<SessionProcessFacade | undefined>;
  stop(): Promise<void>;
};

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export function startSessionProcessLifecycle(
  deps: SessionProcessLifecycleDeps,
): SessionProcessLifecycle {
  let service: SessionProcessFacade | undefined;
  let starting: Promise<SessionProcessFacade | undefined> | undefined;
  let stopped = false;

  const dispose = async (target: SessionProcessFacade) => {
    try {
      await target.dispose();
    } catch (error) {
      deps.log(`Session process dispose failed: ${asError(error).message}`);
    }
  };

  const startWith = (
    createHost: () => Promise<SessionProcessHost> | SessionProcessHost,
  ): Promise<SessionProcessFacade | undefined> => {
    if (stopped) return Promise.resolve(undefined);
    if (service) return Promise.resolve(service);
    if (starting) return starting;
    const run = (async () => {
      let loaded: SessionProcessFacade;
      try {
        const host = await createHost();
        if (stopped) return undefined;
        loaded = await deps.load(host);
      } catch (error) {
        deps.logError(
          "Session process service failed to start",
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
  };

  return {
    get service() {
      return service;
    },
    start(host) {
      return startWith(() => host);
    },
    ensure(createHost) {
      return startWith(createHost);
    },
    async stop() {
      stopped = true;
      const pending = starting;
      const stopping = service;
      service = undefined;
      if (stopping) await dispose(stopping);
      else if (pending) await pending.catch(() => undefined);
    },
  };
}

export async function ensureSessionProcessOrExit(
  lifecycle: SessionProcessLifecycle,
  createHost: () => Promise<SessionProcessHost> | SessionProcessHost,
  exitOnFailure: () => void,
): Promise<SessionProcessFacade | undefined> {
  const service = await lifecycle.ensure(createHost);
  if (!service) {
    exitOnFailure();
    return undefined;
  }
  return service;
}

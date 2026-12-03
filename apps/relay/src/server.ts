import {
  ExtRunner,
  type RunnerHostAdapters,
} from "@codecast/ext-runner/effect";
import { RELAY_MAX_TERMINAL_FRAME_BYTES } from "@codecast/relay-contract";
import { Relay, type RelayConnection } from "@codecast/relay/effect";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { BunRelaySocket } from "./bun-relay-socket";
import type { ServerConfig } from "./config";
import { EXT_RUN_PATH, ExtRunRoute } from "./ext-runner-route";
import { hmacVerifier } from "./token-verifier";

export type RelayServerOptions = {
  readonly extRunAdapters?: RunnerHostAdapters;
};

const defaultExtRunAdapters: RunnerHostAdapters = {
  fetch: (url, init) => fetch(url, init),
};

export function startRelayServer(
  config: ServerConfig,
  options: RelayServerOptions = {},
) {
  const runtime = ManagedRuntime.make(
    Relay.layer(config).pipe(
      Layer.provide(hmacVerifier(config.key, config.previousKey)),
    ),
  );
  const closing = new AbortController();
  const extRuntime = ManagedRuntime.make(
    ExtRunRoute.layer({
      audience: config.audience,
      key: config.key,
      previousKey: config.previousKey,
      bodyTimeoutMs: config.extBodyTimeoutMs,
      closing: closing.signal,
    }).pipe(
      Layer.provide(
        ExtRunner.layer({
          adapters: options.extRunAdapters ?? defaultExtRunAdapters,
        }),
      ),
    ),
  );
  const extRuns = new Set<Promise<Response>>();
  let extClosed = false;
  let extContext: Promise<Context.Context<ExtRunRoute>> | undefined;
  let sockets = 0;
  let allClosed: (() => void) | undefined;
  const server = Bun.serve<{ connection: RelayConnection | null }>({
    hostname: config.hostname,
    port: config.port,
    fetch(request, server) {
      const { pathname } = new URL(request.url);
      if (pathname === "/health" && request.method === "GET") {
        const draining = runtime.runSync(
          Effect.flatMap(Relay, (relay) => relay.isDraining),
        );
        return Response.json(
          { status: draining ? "draining" : "ok" },
          { status: draining ? 503 : 200 },
        );
      }
      if (pathname === EXT_RUN_PATH) {
        if (extClosed)
          return Response.json({ error: "relay is stopping" }, { status: 503 });
        if (extRuns.size >= config.maxConcurrentExtRuns)
          return Response.json(
            { error: "relay is busy" },
            { status: 503, headers: { "retry-after": "1" } },
          );
        extContext ??= extRuntime.context();
        const run = extContext.then((context) =>
          Effect.runPromiseWith(context)(
            Effect.flatMap(ExtRunRoute, (route) => route.handle(request)),
            { signal: request.signal },
          ),
        );
        extRuns.add(run);
        void run.finally(() => extRuns.delete(run)).catch(() => {});
        return run;
      }
      if (pathname !== "/relay") return new Response(null, { status: 404 });
      if (server.upgrade(request, { data: { connection: null } })) return;
      return new Response(null, { status: 426 });
    },
    websocket: {
      maxPayloadLength: RELAY_MAX_TERMINAL_FRAME_BYTES,
      backpressureLimit: RELAY_MAX_TERMINAL_FRAME_BYTES * 4,
      closeOnBackpressureLimit: true,
      perMessageDeflate: false,
      open(ws) {
        sockets++;
        ws.data.connection = runtime.runSync(
          Effect.flatMap(Relay, (relay) => relay.open(new BunRelaySocket(ws))),
        );
      },
      message(ws, message) {
        const connection = ws.data.connection;
        if (connection) runtime.runSync(connection.receive(message));
      },
      drain(ws) {
        const connection = ws.data.connection;
        if (connection && BunRelaySocket.isWritable(ws))
          runtime.runSync(connection.writable);
      },
      close(ws) {
        const connection = ws.data.connection;
        ws.data.connection = null;
        if (connection) runtime.runSync(connection.disconnected);
        sockets--;
        if (sockets === 0) allClosed?.();
      },
    },
  });

  function drain() {
    runtime.runSync(Effect.flatMap(Relay, (relay) => relay.drain));
  }

  let stopping: Promise<void> | undefined;
  async function stopExtRuns() {
    extClosed = true;
    closing.abort();
    await extRuntime.dispose();
    await Promise.allSettled([...extRuns]);
  }

  function stop() {
    if (stopping) return stopping;
    drain();
    const extStopped = stopExtRuns();
    const graceful = Effect.promise(() => {
      if (sockets === 0) return Promise.resolve();
      return new Promise<void>((resolve) => {
        allClosed = resolve;
      });
    });
    stopping = runtime
      .runPromise(Effect.raceFirst(graceful, Effect.sleep(config.drainMs)))
      .then(() => extStopped)
      .then(() => server.stop(true))
      .finally(() => runtime.dispose());
    return stopping;
  }

  return {
    url: server.url,
    drain,
    stop,
    extRunsInFlight: () => extRuns.size,
  };
}

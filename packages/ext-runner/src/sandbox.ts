import * as Effect from "effect/Effect";
import {
  checkCollection,
  checkEvent,
  checkNet,
  checkSecret,
  checkSessions,
  GrantSet,
  type CallerAccess,
  type CapabilityCheck,
} from "./capabilities";
import {
  guardedFetch,
  setHeader,
  systemLookup,
  validHeaderName,
  validHeaderValue,
  type GuardedFetch,
  type HostLookup,
} from "./net-guard";
import { boundedLineReader } from "./ndjson";
import type { ChildMessage, ChildStartMessage, EntryKind } from "./protocol";
import {
  initialRunnerExecution,
  isRunnerTerminal,
  resolveRunnerLimits,
  transitionRunnerExecution,
  type RunnerExecutionEvent,
  type RunnerExecutionState,
  type RunnerLimits,
  type RunnerTerminalPhase,
} from "./runner-state";
import type { SandboxWorker, WorkerPool } from "./worker-pool";

export type RunnerFetch = GuardedFetch;

export type RunnerHostAdapters = {
  readonly read?: (collection: string, query: unknown) => Promise<unknown>;
  readonly write?: (collection: string, doc: unknown) => Promise<unknown>;
  readonly fetch?: RunnerFetch;
  readonly lookup?: HostLookup;
  readonly secret?: (
    name: string,
    requestOrigin: string,
  ) => { readonly value: string; readonly origin: string } | undefined;
  readonly sendToSession?: (params: unknown) => Promise<unknown>;
  readonly startSession?: (params: unknown) => Promise<unknown>;
};

export type RunRequest = {
  readonly extensionId: string;
  readonly source: string;
  readonly entry: { readonly kind: EntryKind; readonly name: string };
  readonly payload?: unknown;
  readonly grants: readonly string[];
  readonly caller: CallerAccess;
  readonly now: number;
  readonly limits?: Partial<RunnerLimits>;
};

export type RunResult = {
  readonly phase: RunnerTerminalPhase;
  readonly value?: unknown;
  readonly logs: readonly string[];
  readonly reason?: string;
  readonly missingCapability?: string;
  readonly outboundRequests: number;
  readonly outputBytes: number;
};

type Served = { readonly ok: boolean; readonly body: string };

type Driver = {
  readonly apply: (event: RunnerExecutionEvent) => boolean;
  readonly signal: AbortSignal;
};

class CallDenied extends Error {}

function demand(driver: Driver, check: CapabilityCheck): void {
  if (check.ok) return;
  driver.apply({
    type: "capability_denied",
    capability: check.capability,
    reason: check.reason,
  });
  throw new CallDenied(check.reason);
}

const NEWLINE = 10;

const text = (value: unknown) =>
  typeof value === "string" ? value : String(value);

async function serveCall(
  method: string,
  args: readonly unknown[],
  request: RunRequest,
  grants: GrantSet,
  adapters: RunnerHostAdapters,
  limits: RunnerLimits,
  driver: Driver,
): Promise<Served> {
  const json = (value: unknown): Served => ({
    ok: true,
    body: value === undefined ? "" : JSON.stringify(value),
  });
  const unavailable = (what: string): Served => ({
    ok: false,
    body: `${what} is not available on this host`,
  });
  switch (method) {
    case "read":
    case "write": {
      const collection = text(args[0]);
      demand(
        driver,
        checkCollection(grants, request.caller, method, collection),
      );
      const adapter = method === "read" ? adapters.read : adapters.write;
      if (!adapter) return unavailable(method);
      return json(await adapter(collection, args[1]));
    }
    case "sessions.send":
    case "sessions.start": {
      demand(driver, checkSessions(grants, method));
      const adapter =
        method === "sessions.send"
          ? adapters.sendToSession
          : adapters.startSession;
      if (!adapter) return unavailable(method);
      return json(await adapter(args[0]));
    }
    case "net.fetch": {
      const net = checkNet(grants, text(args[0]));
      if (!net.ok) {
        demand(driver, net);
        return unavailable("net.fetch");
      }
      if (!driver.apply({ type: "outbound_request" }))
        throw new CallDenied("Run ended");
      const init = (
        args[1] && typeof args[1] === "object" ? args[1] : {}
      ) as Record<string, unknown>;
      const headers: Record<string, string> = {};
      if (init.headers && typeof init.headers === "object") {
        for (const [key, value] of Object.entries(init.headers)) {
          const headerValue = text(value);
          if (!validHeaderName(key) || !validHeaderValue(headerValue))
            return { ok: false, body: `Invalid header ${JSON.stringify(key)}` };
          setHeader(headers, key, headerValue);
        }
      }
      const secretRef = init.secret as
        | { name?: unknown; header?: unknown; prefix?: unknown }
        | undefined;
      if (secretRef && typeof secretRef === "object") {
        const name = text(secretRef.name);
        const header =
          secretRef.header === undefined
            ? "authorization"
            : text(secretRef.header);
        const prefix =
          secretRef.prefix === undefined ? "" : text(secretRef.prefix);
        if (!validHeaderName(header) || !validHeaderValue(prefix))
          return { ok: false, body: "Invalid secret header" };
        const record = adapters.secret?.(name, net.origin);
        demand(driver, checkSecret(grants, name, record?.origin, net.origin));
        if (!validHeaderValue(record!.value))
          return { ok: false, body: "Invalid secret value" };
        setHeader(headers, header, `${prefix}${record!.value}`);
      }
      if (!adapters.fetch) return unavailable("net.fetch");
      return json(
        await guardedFetch({
          url: net.url,
          init: {
            method: typeof init.method === "string" ? init.method : "GET",
            headers,
            body: typeof init.body === "string" ? init.body : undefined,
            redirect: "manual",
            signal: driver.signal,
          },
          fetch: adapters.fetch,
          lookup: adapters.lookup ?? systemLookup,
          maxBodyBytes: limits.maxOutputBytes,
        }),
      );
    }
    default:
      return { ok: false, body: "Unknown capability call" };
  }
}

function result(
  state: RunnerExecutionState,
  logs: string[],
  value: unknown,
): RunResult {
  return {
    phase: state.phase as RunnerTerminalPhase,
    ...(state.phase === "completed" && value !== undefined ? { value } : {}),
    logs,
    ...(state.reason !== undefined ? { reason: state.reason } : {}),
    ...(state.missingCapability !== undefined
      ? { missingCapability: state.missingCapability }
      : {}),
    outboundRequests: state.outboundRequests,
    outputBytes: state.outputBytes,
  };
}

export function runSandboxed(
  request: RunRequest,
  adapters: RunnerHostAdapters,
  track: (cancel: () => void) => () => void,
  pool: WorkerPool,
): Effect.Effect<RunResult> {
  return Effect.callback<RunResult>((resume) => {
    const limits = resolveRunnerLimits(request.limits);
    const grants = new GrantSet(request.grants);
    const logs: string[] = [];
    const abort = new AbortController();
    const timers: ReturnType<typeof setTimeout>[] = [];
    let state = initialRunnerExecution(limits);
    let value: unknown;
    let worker: SandboxWorker | undefined;
    let childFinished = false;
    let retried = false;
    let reading = false;
    let untrack = () => {};

    const ended = () => isRunnerTerminal(state.phase);
    const settle = () => {
      if (worker)
        pool.release(
          worker,
          childFinished &&
            (state.phase === "completed" || state.phase === "failed"),
        );
      resume(Effect.succeed(result(state, logs, value)));
    };
    const finish = () => {
      for (const timer of timers) clearTimeout(timer);
      abort.abort();
      untrack();
      if (!reading) settle();
    };
    const apply = (event: RunnerExecutionEvent): boolean => {
      if (ended()) return false;
      const transition = transitionRunnerExecution(state, event);
      state = transition.state;
      if (ended()) {
        finish();
        return false;
      }
      return transition.accepted;
    };
    const violation = (what: string) =>
      apply({
        type: "fail",
        reason: `Protocol violation: ${what} while ${state.phase}`,
      });
    const malformed = () =>
      apply({ type: "fail", reason: "Malformed sandbox message" });
    const driver: Driver = { apply, signal: abort.signal };

    if (request.entry.kind === "event") {
      const check = checkEvent(grants, request.entry.name);
      if (!check.ok) {
        apply({
          type: "capability_denied",
          capability: check.capability,
          reason: check.reason,
        });
        return;
      }
    }
    apply({ type: "start" });
    const reply = (id: number, served: Served) => {
      if (ended() || !worker) return;
      worker.send({ t: "reply", id, ok: served.ok, body: served.body });
    };
    const onMessage = (message: ChildMessage) => {
      switch (message.t) {
        case "entered":
          if (!apply({ type: "entered_handler" })) violation("entered");
          return;
        case "log":
          if (state.phase !== "running") violation("log");
          else logs.push(message.text);
          return;
        case "memory":
          apply({ type: "memory_limit", bytes: limits.maxMemoryBytes });
          return;
        case "timeout":
          apply({ type: "timeout" });
          return;
        case "error":
          if (typeof message.message !== "string") {
            malformed();
            return;
          }
          childFinished = true;
          apply({ type: "fail", reason: message.message });
          return;
        case "done": {
          if (state.phase !== "running") {
            violation("done");
            return;
          }
          if (typeof message.value !== "string") {
            malformed();
            return;
          }
          let parsed: unknown;
          try {
            parsed =
              message.value === "" ? undefined : JSON.parse(message.value);
          } catch {
            apply({ type: "fail", reason: "Handler result was not JSON" });
            return;
          }
          value = parsed;
          childFinished = true;
          apply({ type: "complete" });
          return;
        }
        case "call": {
          if (state.phase !== "running") {
            violation("call");
            return;
          }
          let args: unknown;
          try {
            args = JSON.parse(message.args);
          } catch {
            apply({ type: "fail", reason: "Malformed capability call" });
            return;
          }
          if (!Array.isArray(args)) {
            apply({ type: "fail", reason: "Malformed capability call" });
            return;
          }
          serveCall(
            message.method,
            args,
            request,
            grants,
            adapters,
            limits,
            driver,
          ).then(
            (served) => reply(message.id, served),
            (error: unknown) => {
              if (error instanceof CallDenied) return;
              reply(message.id, {
                ok: false,
                body:
                  error instanceof Error
                    ? error.message
                    : "Capability call failed",
              });
            },
          );
          return;
        }
        default:
          violation("unknown message");
      }
    };
    const start: ChildStartMessage = {
      t: "start",
      source: request.source,
      kind: request.entry.kind,
      name: request.entry.name,
      payload: JSON.stringify(request.payload ?? null),
      now: request.now,
      cpuTimeoutMs: limits.cpuTimeoutMs,
      maxMemoryBytes: limits.maxMemoryBytes,
    };
    const launch = (): void => {
      let acquired: SandboxWorker;
      try {
        acquired = pool.acquire();
      } catch (error) {
        apply({
          type: "fail",
          reason: `Sandbox failed to start: ${String(error)}`,
        });
        return;
      }
      worker = acquired;
      const reused = acquired.runs > 0;
      let heard = false;
      const retryOnFreshWorker = () => {
        if (!reused || heard || retried || ended()) return false;
        retried = true;
        worker = undefined;
        pool.release(acquired, false);
        launch();
        return true;
      };
      const read = boundedLineReader(
        limits.maxOutputBytes + 64 * 1024,
        (line) => {
          if (ended()) {
            acquired.kill();
            return;
          }
          let message: ChildMessage;
          try {
            message = JSON.parse(line) as ChildMessage;
          } catch {
            malformed();
            return;
          }
          onMessage(message);
        },
        () => apply({ type: "output_chunk", bytes: limits.maxOutputBytes + 1 }),
      );
      acquired.begin({
        chunk: (chunk) => {
          if (worker !== acquired || ended()) {
            acquired.kill();
            return;
          }
          heard = true;
          if (!apply({ type: "output_chunk", bytes: chunk.byteLength })) return;
          reading = true;
          try {
            read(chunk);
          } finally {
            reading = false;
          }
          if (!ended()) return;
          if (chunk.lastIndexOf(NEWLINE) !== chunk.byteLength - 1)
            acquired.kill();
          settle();
        },
        exit: (code) => {
          if (worker !== acquired || ended()) return;
          if (retryOnFreshWorker()) return;
          apply({
            type: "fail",
            reason: `Sandbox exited with code ${code}${acquired.stderr ? `: ${acquired.stderr.slice(0, 500)}` : ""}`,
          });
        },
      });
      if (acquired.send(start)) return;
      if (!retryOnFreshWorker())
        apply({ type: "fail", reason: "Sandbox did not accept the run" });
    };
    untrack = track(() => apply({ type: "cancel" }));
    timers.push(
      setTimeout(() => apply({ type: "timeout" }), limits.wallTimeoutMs),
    );
    launch();
    if (ended()) return;
    return Effect.sync(() => {
      apply({ type: "cancel" });
    });
  });
}

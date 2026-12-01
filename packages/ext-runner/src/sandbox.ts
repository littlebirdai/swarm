import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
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
  encodeLine,
  lineReader,
  type BridgeCall,
  type ChildMessage,
  type ChildStartMessage,
  type EntryKind,
} from "./protocol";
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

export type RunnerFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    redirect: "manual";
    signal: AbortSignal;
  },
) => Promise<Response>;

export type RunnerHostAdapters = {
  readonly read?: (collection: string, query: unknown) => Promise<unknown>;
  readonly write?: (collection: string, doc: unknown) => Promise<unknown>;
  readonly fetch?: RunnerFetch;
  readonly secret?: (
    name: string,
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

export type SandboxSpawnSpec = {
  readonly cmd: readonly string[];
  readonly env: Record<string, string>;
  readonly cwd: string;
};

const CHILD_PATH = fileURLToPath(
  new URL("./sandbox-child.ts", import.meta.url),
);
const STDERR_LIMIT = 16 * 1024;

export function sandboxSpawnSpec(): SandboxSpawnSpec {
  return {
    cmd: [process.execPath, CHILD_PATH],
    env: { PATH: "/usr/bin:/bin", NO_COLOR: "1" },
    cwd: tmpdir(),
  };
}

type Served =
  | { readonly ok: true; readonly body: string }
  | { readonly ok: false; readonly body: string };

type Driver = {
  readonly apply: (event: RunnerExecutionEvent) => boolean;
  readonly signal: AbortSignal;
};

function refuse(driver: Driver, check: CapabilityCheck): boolean {
  if (check.ok) return false;
  driver.apply({
    type: "capability_denied",
    capability: check.capability,
    reason: check.reason,
  });
  return true;
}

async function serveCall(
  call: BridgeCall,
  request: RunRequest,
  grants: GrantSet,
  adapters: RunnerHostAdapters,
  limits: RunnerLimits,
  driver: Driver,
): Promise<Served | undefined> {
  const json = (value: unknown): Served => ({
    ok: true,
    body: value === undefined ? "" : JSON.stringify(value),
  });
  const unavailable = (what: string): Served => ({
    ok: false,
    body: `${what} is not available on this host`,
  });
  const params = (call.params ?? {}) as Record<string, unknown>;
  switch (call.method) {
    case "read":
    case "write": {
      const collection = String(params.collection);
      if (
        refuse(
          driver,
          checkCollection(grants, request.caller, call.method, collection),
        )
      )
        return undefined;
      const adapter = call.method === "read" ? adapters.read : adapters.write;
      if (!adapter) return unavailable(call.method);
      return json(
        await adapter(
          collection,
          call.method === "read" ? params.query : params.doc,
        ),
      );
    }
    case "sessions.send":
    case "sessions.start": {
      if (refuse(driver, checkSessions(grants, call.method))) return undefined;
      const adapter =
        call.method === "sessions.send"
          ? adapters.sendToSession
          : adapters.startSession;
      if (!adapter) return unavailable(call.method);
      return json(await adapter(call.params));
    }
    case "net.fetch": {
      const net = checkNet(grants, String(params.url));
      if (!net.ok) {
        driver.apply({
          type: "capability_denied",
          capability: net.capability,
          reason: net.reason,
        });
        return undefined;
      }
      if (!driver.apply({ type: "outbound_request" })) return undefined;
      const headers: Record<string, string> = {};
      const given = params.headers;
      if (given && typeof given === "object")
        for (const [key, value] of Object.entries(given))
          headers[key] = String(value);
      const secretRef = params.secret as
        | { name?: unknown; header?: unknown; prefix?: unknown }
        | undefined;
      if (secretRef) {
        const name = String(secretRef.name);
        const record = adapters.secret?.(name);
        if (
          refuse(driver, checkSecret(grants, name, record?.origin, net.origin))
        )
          return undefined;
        headers[String(secretRef.header ?? "authorization")] =
          `${secretRef.prefix === undefined ? "" : String(secretRef.prefix)}${record!.value}`;
      }
      if (!adapters.fetch) return unavailable("net.fetch");
      const response = await adapters.fetch(net.url, {
        method: typeof params.method === "string" ? params.method : "GET",
        headers,
        body: typeof params.body === "string" ? params.body : undefined,
        redirect: "manual",
        signal: driver.signal,
      });
      const buffer = await response.arrayBuffer();
      if (buffer.byteLength > limits.maxOutputBytes)
        return { ok: false, body: "Response body is too large" };
      return json({
        status: response.status,
        headers: Object.fromEntries(response.headers.entries()),
        body: new TextDecoder().decode(buffer),
      });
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
  track: (kill: () => void) => () => void,
): Effect.Effect<RunResult> {
  return Effect.callback<RunResult>((resume) => {
    const limits = resolveRunnerLimits(request.limits);
    const grants = new GrantSet(request.grants);
    const logs: string[] = [];
    const abort = new AbortController();
    let state = initialRunnerExecution(limits);
    let value: unknown;
    let child: ReturnType<typeof Bun.spawn> | undefined;
    let untrack = () => {};
    let spent = 0;
    let resumedAt: number | undefined;
    let activeTimer: ReturnType<typeof setTimeout> | undefined;
    let inflight = 0;
    let finished = false;
    const timers: ReturnType<typeof setTimeout>[] = [];

    const pauseClock = () => {
      if (resumedAt === undefined) return;
      spent += performance.now() - resumedAt;
      resumedAt = undefined;
      clearTimeout(activeTimer);
    };
    const resumeClock = () => {
      if (resumedAt !== undefined || inflight > 0 || state.phase !== "running")
        return;
      resumedAt = performance.now();
      activeTimer = setTimeout(
        () => apply({ type: "timeout" }),
        Math.max(0, limits.cpuTimeoutMs - spent),
      );
    };
    const cleanup = () => {
      pauseClock();
      for (const timer of timers) clearTimeout(timer);
      abort.abort();
      untrack();
      child?.kill("SIGKILL");
    };
    const finish = () => {
      if (finished) return;
      finished = true;
      cleanup();
      resume(Effect.succeed(result(state, logs, value)));
    };
    const apply = (event: RunnerExecutionEvent): boolean => {
      state = transitionRunnerExecution(state, event).state;
      if (isRunnerTerminal(state.phase)) {
        finish();
        return false;
      }
      return true;
    };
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
    const spec = sandboxSpawnSpec();
    try {
      child = Bun.spawn([...spec.cmd], {
        env: spec.env,
        cwd: spec.cwd,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
    } catch (error) {
      apply({
        type: "fail",
        reason: `Sandbox failed to start: ${String(error)}`,
      });
      return;
    }
    const proc = child;
    untrack = track(() => {
      apply({ type: "cancel" });
    });
    timers.push(
      setTimeout(() => apply({ type: "timeout" }), limits.wallTimeoutMs),
    );
    const stdin = proc.stdin as import("bun").FileSink;
    const reply = (id: number, served: Served) => {
      if (finished) return;
      stdin.write(
        encodeLine({ t: "reply", id, ok: served.ok, body: served.body }),
      );
      stdin.flush();
    };
    const onMessage = (message: ChildMessage) => {
      switch (message.t) {
        case "entered":
          if (apply({ type: "entered_handler" })) resumeClock();
          return;
        case "log":
          logs.push(message.text);
          return;
        case "memory":
          apply({ type: "memory_limit", bytes: message.bytes });
          return;
        case "error":
          apply({ type: "fail", reason: message.message });
          return;
        case "done":
          try {
            value =
              message.value === "" ? undefined : JSON.parse(message.value);
          } catch {
            apply({ type: "fail", reason: "Handler result was not JSON" });
            return;
          }
          apply({ type: "complete" });
          return;
        case "call": {
          let call: BridgeCall;
          try {
            call = JSON.parse(message.body) as BridgeCall;
          } catch {
            apply({ type: "fail", reason: "Malformed capability call" });
            return;
          }
          inflight++;
          pauseClock();
          serveCall(call, request, grants, adapters, limits, driver)
            .catch((error: unknown): Served => ({
              ok: false,
              body: error instanceof Error ? error.message : String(error),
            }))
            .then((served) => {
              inflight--;
              if (served && !finished) {
                reply(message.id, served);
                resumeClock();
              }
            });
          return;
        }
      }
    };
    const read = lineReader((line) => {
      if (finished) return;
      let message: ChildMessage;
      try {
        message = JSON.parse(line) as ChildMessage;
      } catch {
        apply({ type: "fail", reason: "Malformed sandbox message" });
        return;
      }
      onMessage(message);
    });
    let stderr = "";
    (async () => {
      for await (const chunk of proc.stderr as ReadableStream<Uint8Array>) {
        if (stderr.length < STDERR_LIMIT)
          stderr += new TextDecoder().decode(chunk);
      }
    })().catch(() => {});
    (async () => {
      for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
        if (finished) return;
        if (!apply({ type: "output_chunk", bytes: chunk.byteLength })) return;
        read(chunk);
      }
    })()
      .catch(() => {})
      .finally(async () => {
        const code = await proc.exited;
        if (!finished)
          apply({
            type: "fail",
            reason: `Sandbox exited with code ${code}${stderr ? `: ${stderr.slice(0, 500)}` : ""}`,
          });
      });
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
    stdin.write(encodeLine(start));
    stdin.flush();
    return Effect.sync(() => {
      apply({ type: "cancel" });
    });
  });
}

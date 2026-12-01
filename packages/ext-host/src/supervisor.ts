import {
  closeSync,
  constants,
  openSync,
  readdirSync,
  readFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import * as Data from "effect/Data";
import {
  checkExec,
  checkFs,
  checkHostNet,
  checkProvider,
  scrubHostEnv,
  type HostGrant,
} from "./host-capabilities";
import {
  encodeLine,
  lineReader,
  type HostCall,
  type HostChildMessage,
  type HostChildStart,
} from "./host-protocol";
import {
  DEFAULT_CRASH_LOOP,
  hostProcessExpected,
  initialHostExtension,
  transitionHostExtension,
  type CrashLoopPolicy,
  type HostExtensionEvent,
  type HostExtensionPhase,
  type HostExtensionState,
} from "./host-state";

export class HostRefusedError extends Data.TaggedError("HostRefusedError")<{
  readonly extensionId: string;
  readonly phase: HostExtensionPhase;
  readonly reason: string;
}> {}

export class HostUnknownExtensionError extends Data.TaggedError(
  "HostUnknownExtensionError",
)<{
  readonly extensionId: string;
}> {}

export class HostInvokeError extends Data.TaggedError("HostInvokeError")<{
  readonly extensionId: string;
  readonly reason: string;
}> {}

export type HostSupervisorError =
  | HostRefusedError
  | HostUnknownExtensionError
  | HostInvokeError;

export type HostLimits = {
  readonly maxMemoryBytes: number;
  readonly maxMessageBytes: number;
  readonly invokeTimeoutMs: number;
  readonly heartbeatIntervalMs: number;
  readonly heartbeatTimeoutMs: number;
  readonly stopGraceMs: number;
  readonly loadTimeoutMs: number;
};

export const DEFAULT_HOST_LIMITS: HostLimits = {
  maxMemoryBytes: 256 * 1024 * 1024,
  maxMessageBytes: 4 * 1024 * 1024,
  invokeTimeoutMs: 30_000,
  heartbeatIntervalMs: 1_000,
  heartbeatTimeoutMs: 5_000,
  stopGraceMs: 2_000,
  loadTimeoutMs: 1_000,
};

export type HostFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    redirect: "manual";
  },
) => Promise<Response>;

export type HostAdapters = {
  readonly fetch?: HostFetch;
  readonly provider?: (agent: string, input: unknown) => Promise<unknown>;
};

export type HostSupervisorOptions = {
  readonly machineId: string;
  readonly adapters?: HostAdapters;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly limits?: Partial<HostLimits>;
  readonly crashLoop?: Partial<CrashLoopPolicy>;
};

export type HostExtensionSpec = {
  readonly id: string;
  readonly source: string;
  readonly grant: HostGrant;
};

export type HostExtensionSnapshot = {
  readonly id: string;
  readonly phase: HostExtensionPhase;
  readonly reason?: string;
  readonly pid?: number;
  readonly crashCount: number;
  readonly logs: readonly string[];
};

type Pending = {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: HostSupervisorError) => void;
  readonly timer: ReturnType<typeof setTimeout>;
};

type Entry = {
  readonly id: string;
  source: string;
  state: HostExtensionState;
  proc?: ReturnType<typeof Bun.spawn>;
  generation: number;
  heartbeat?: ReturnType<typeof setTimeout>;
  invokes: Map<number, Pending>;
  nextInvoke: number;
  waiters: Set<() => void>;
  logs: string[];
};

const CHILD_PATH = fileURLToPath(new URL("./host-child.ts", import.meta.url));
const LOG_LIMIT = 200;
const EXEC_OUTPUT_LIMIT = 1024 * 1024;

export function hostSpawnSpec(
  env: Readonly<Record<string, string | undefined>>,
) {
  return {
    cmd: [process.execPath, CHILD_PATH] as const,
    env: scrubHostEnv(env),
    cwd: tmpdir(),
  };
}

async function readCapped(
  stream: ReadableStream<Uint8Array>,
  limit: number,
): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of stream) {
    if (text.length < limit) text += decoder.decode(chunk, { stream: true });
  }
  return text.slice(0, limit);
}

export function createHostSupervisor(options: HostSupervisorOptions) {
  const limits: HostLimits = { ...DEFAULT_HOST_LIMITS, ...options.limits };
  const crashLoop: CrashLoopPolicy = {
    ...DEFAULT_CRASH_LOOP,
    ...options.crashLoop,
  };
  const env = scrubHostEnv(options.env ?? process.env);
  const adapters = options.adapters ?? {};
  const entries = new Map<string, Entry>();
  let closed = false;

  const snapshot = (entry: Entry): HostExtensionSnapshot => ({
    id: entry.id,
    phase: entry.state.phase,
    ...(entry.state.reason !== undefined ? { reason: entry.state.reason } : {}),
    ...(entry.proc ? { pid: entry.proc.pid } : {}),
    crashCount: entry.state.crashTimes.length,
    logs: [...entry.logs],
  });

  const refused = (entry: Entry, reason?: string) =>
    new HostRefusedError({
      extensionId: entry.id,
      phase: entry.state.phase,
      reason:
        reason ?? entry.state.reason ?? `Extension is ${entry.state.phase}`,
    });

  const rejectInvokes = (entry: Entry) => {
    for (const [id, pending] of entry.invokes) {
      clearTimeout(pending.timer);
      entry.invokes.delete(id);
      pending.reject(refused(entry));
    }
  };

  const discardProcess = (entry: Entry) => {
    const proc = entry.proc;
    clearTimeout(entry.heartbeat);
    entry.proc = undefined;
    entry.generation++;
    if (!proc) return;
    proc.kill("SIGTERM");
    proc.kill("SIGKILL");
  };

  const armHeartbeat = (entry: Entry, generation: number) => {
    clearTimeout(entry.heartbeat);
    entry.heartbeat = setTimeout(() => {
      if (entry.generation !== generation) return;
      dispatch(entry, { type: "heartbeat_timeout", at: Date.now() });
      if (entry.generation === generation && entry.state.phase === "degraded")
        armHeartbeat(entry, generation);
    }, limits.heartbeatTimeoutMs);
  };

  function dispatch(entry: Entry, event: HostExtensionEvent): boolean {
    const before = entry.state.phase;
    const transition = transitionHostExtension(entry.state, event);
    entry.state = transition.state;
    const phase = entry.state.phase;
    if (transition.accepted) {
      const restarted =
        (event.type === "process_crashed" ||
          event.type === "heartbeat_timeout") &&
        (phase === "starting" || phase === "crashed");
      if (restarted || !hostProcessExpected(phase)) {
        discardProcess(entry);
        rejectInvokes(entry);
      }
      if (phase === "stopping" && before !== "stopping") {
        rejectInvokes(entry);
        const proc = entry.proc;
        if (proc) {
          proc.kill("SIGTERM");
          setTimeout(() => proc.kill("SIGKILL"), limits.stopGraceMs);
        } else dispatch(entry, { type: "stopped" });
      }
      if (phase === "starting" && !entry.proc && !closed) spawn(entry);
    }
    for (const waiter of [...entry.waiters]) waiter();
    return transition.accepted;
  }

  function spawn(entry: Entry): void {
    const generation = ++entry.generation;
    const spec = hostSpawnSpec(env);
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn([...spec.cmd], {
        env: spec.env,
        cwd: spec.cwd,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
    } catch (error) {
      queueMicrotask(() =>
        dispatch(entry, {
          type: "process_crashed",
          at: Date.now(),
          reason: String(error),
        }),
      );
      return;
    }
    entry.proc = proc;
    const stdin = proc.stdin as import("bun").FileSink;
    const send = (message: unknown) => {
      if (entry.generation !== generation) return;
      try {
        stdin.write(encodeLine(message));
        stdin.flush();
      } catch {}
    };
    const read = lineReader((line) => {
      if (entry.generation !== generation) return;
      if (line.length > limits.maxMessageBytes) {
        dispatch(entry, {
          type: "resource_exceeded",
          reason: "Message exceeded size limit",
        });
        return;
      }
      let message: HostChildMessage;
      try {
        message = JSON.parse(line) as HostChildMessage;
      } catch {
        dispatch(entry, {
          type: "process_crashed",
          at: Date.now(),
          reason: "Malformed message",
        });
        return;
      }
      onMessage(entry, generation, message, send);
    });
    const stderr = readCapped(
      proc.stderr as ReadableStream<Uint8Array>,
      4096,
    ).catch(() => "");
    (async () => {
      for await (const chunk of proc.stdout as ReadableStream<Uint8Array>)
        read(chunk);
    })()
      .catch(() => {})
      .finally(async () => {
        const code = await proc.exited;
        if (entry.generation !== generation) return;
        clearTimeout(entry.heartbeat);
        entry.proc = undefined;
        if (entry.state.phase === "stopping")
          dispatch(entry, { type: "stopped" });
        else {
          const detail = (await stderr).trim().split("\n").slice(-3).join(" ");
          dispatch(entry, {
            type: "process_crashed",
            at: Date.now(),
            reason: `Process exited with code ${code}${detail ? `: ${detail}` : ""}`,
          });
        }
      });
    const start: HostChildStart = {
      t: "start",
      source: entry.source,
      heartbeatIntervalMs: limits.heartbeatIntervalMs,
      loadTimeoutMs: limits.loadTimeoutMs,
    };
    send(start);
    armHeartbeat(entry, generation);
  }

  function onMessage(
    entry: Entry,
    generation: number,
    message: HostChildMessage,
    send: (message: unknown) => void,
  ): void {
    switch (message.t) {
      case "ready":
        armHeartbeat(entry, generation);
        dispatch(entry, { type: "ready" });
        return;
      case "heartbeat":
        armHeartbeat(entry, generation);
        if (message.rss > limits.maxMemoryBytes) {
          dispatch(entry, {
            type: "resource_exceeded",
            reason: `Memory ${message.rss} bytes exceeded ${limits.maxMemoryBytes}`,
          });
          return;
        }
        if (entry.state.phase === "degraded")
          dispatch(entry, { type: "ready" });
        return;
      case "log":
        entry.logs.push(message.text);
        if (entry.logs.length > LOG_LIMIT)
          entry.logs.splice(0, entry.logs.length - LOG_LIMIT);
        return;
      case "result": {
        const pending = entry.invokes.get(message.id);
        if (!pending) return;
        entry.invokes.delete(message.id);
        clearTimeout(pending.timer);
        if (!message.ok) {
          pending.reject(
            new HostInvokeError({
              extensionId: entry.id,
              reason: message.body,
            }),
          );
          return;
        }
        try {
          pending.resolve(
            message.body === "" ? undefined : JSON.parse(message.body),
          );
        } catch {
          pending.reject(
            new HostInvokeError({
              extensionId: entry.id,
              reason: "Result was not JSON",
            }),
          );
        }
        return;
      }
      case "call": {
        serve(entry, message.body).then(
          (body) => send({ t: "reply", id: message.id, ok: true, body }),
          (error: unknown) =>
            send({
              t: "reply",
              id: message.id,
              ok: false,
              body: error instanceof Error ? error.message : String(error),
            }),
        );
        return;
      }
    }
  }

  async function serve(entry: Entry, body: string): Promise<string> {
    const phase = entry.state.phase;
    if (phase !== "running" && phase !== "degraded")
      throw new Error(`Extension is ${phase}`);
    const grant = entry.state.grant;
    if (!grant) throw new Error("Extension has no grant");
    const call = JSON.parse(body) as HostCall;
    const params = (call.params ?? {}) as Record<string, unknown>;
    const json = (value: unknown) =>
      value === undefined ? "" : JSON.stringify(value);
    const deny = (check: { capability: string; reason: string }): never => {
      throw new Error(
        check.reason.startsWith("Missing capability")
          ? check.reason
          : `Denied ${check.capability}: ${check.reason}`,
      );
    };
    switch (call.method) {
      case "fs.read": {
        const check = checkFs(grant, options.machineId, String(params.path));
        if (!check.ok) return deny(check);
        return json(readFileSync(check.path, "utf8"));
      }
      case "fs.list": {
        const check = checkFs(grant, options.machineId, String(params.path));
        if (!check.ok) return deny(check);
        return json(readdirSync(check.path).sort());
      }
      case "fs.write": {
        const check = checkFs(grant, options.machineId, String(params.path));
        if (!check.ok) return deny(check);
        const fd = openSync(
          check.path,
          constants.O_WRONLY |
            constants.O_CREAT |
            constants.O_TRUNC |
            constants.O_NOFOLLOW,
          0o600,
        );
        try {
          writeSync(fd, String(params.text));
        } finally {
          closeSync(fd);
        }
        return "";
      }
      case "exec": {
        const check = checkExec(
          grant,
          options.machineId,
          params.command,
          params.args,
        );
        if (!check.ok) return deny(check);
        const child = Bun.spawn([...check.argv], {
          env,
          cwd: tmpdir(),
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        });
        const timer = setTimeout(
          () => child.kill("SIGKILL"),
          limits.invokeTimeoutMs,
        );
        try {
          const [stdout, stderr, code] = await Promise.all([
            readCapped(
              child.stdout as ReadableStream<Uint8Array>,
              EXEC_OUTPUT_LIMIT,
            ),
            readCapped(
              child.stderr as ReadableStream<Uint8Array>,
              EXEC_OUTPUT_LIMIT,
            ),
            child.exited,
          ]);
          return json({ code, stdout, stderr });
        } finally {
          clearTimeout(timer);
        }
      }
      case "net.fetch": {
        const check = checkHostNet(
          grant,
          options.machineId,
          String(params.url),
        );
        if (!check.ok) return deny(check);
        const headers: Record<string, string> = {};
        if (params.headers && typeof params.headers === "object")
          for (const [key, value] of Object.entries(params.headers))
            headers[key] = String(value);
        const response = await (adapters.fetch ?? fetch)(check.url, {
          method: typeof params.method === "string" ? params.method : "GET",
          headers,
          body: typeof params.body === "string" ? params.body : undefined,
          redirect: "manual",
        });
        const text = await response.text();
        if (text.length > limits.maxMessageBytes)
          throw new Error("Response body is too large");
        return json({ status: response.status, body: text });
      }
      case "provider.run": {
        const check = checkProvider(grant, options.machineId, params.agent);
        if (!check.ok) return deny(check);
        if (!adapters.provider)
          throw new Error("No provider adapter on this machine");
        return json(await adapters.provider(check.agent, params.input));
      }
      default:
        throw new Error("Unknown capability call");
    }
  }

  const lookup = (id: string): Entry => {
    const entry = entries.get(id);
    if (!entry) throw new HostUnknownExtensionError({ extensionId: id });
    return entry;
  };

  const waitFor = (
    entry: Entry,
    done: (phase: HostExtensionPhase) => boolean,
    signal?: AbortSignal,
  ): Promise<HostExtensionSnapshot> =>
    new Promise((resolve, reject) => {
      const check = () => {
        if (signal?.aborted) {
          entry.waiters.delete(check);
          reject(refused(entry, "Aborted"));
          return;
        }
        if (!done(entry.state.phase)) return;
        entry.waiters.delete(check);
        resolve(snapshot(entry));
      };
      entry.waiters.add(check);
      signal?.addEventListener("abort", check, { once: true });
      check();
    });

  return {
    install(spec: HostExtensionSpec): HostExtensionSnapshot {
      if (closed)
        throw new HostRefusedError({
          extensionId: spec.id,
          phase: "uninstalled",
          reason: "Supervisor is closed",
        });
      const existing = entries.get(spec.id);
      const entry: Entry = existing ?? {
        id: spec.id,
        source: spec.source,
        state: initialHostExtension(crashLoop),
        generation: 0,
        invokes: new Map(),
        nextInvoke: 1,
        waiters: new Set(),
        logs: [],
      };
      if (!dispatch(entry, { type: "install", grant: spec.grant }))
        throw refused(entry, `Extension is already ${entry.state.phase}`);
      entry.source = spec.source;
      entries.set(spec.id, entry);
      return snapshot(entry);
    },
    async start(
      id: string,
      signal?: AbortSignal,
    ): Promise<HostExtensionSnapshot> {
      const entry = lookup(id);
      if (closed) throw refused(entry, "Supervisor is closed");
      const phase = entry.state.phase;
      if (phase !== "running" && phase !== "starting" && phase !== "degraded") {
        if (!dispatch(entry, { type: "start" })) throw refused(entry);
      }
      const settled = await waitFor(
        entry,
        (next) => next !== "starting",
        signal,
      );
      if (settled.phase !== "running" && settled.phase !== "degraded")
        throw refused(entry);
      return settled;
    },
    invoke(
      id: string,
      name: string,
      payload: unknown,
      signal?: AbortSignal,
    ): Promise<unknown> {
      const entry = lookup(id);
      const phase = entry.state.phase;
      if ((phase !== "running" && phase !== "degraded") || !entry.proc)
        return Promise.reject(refused(entry));
      let text: string;
      try {
        text = JSON.stringify(payload ?? null);
      } catch {
        return Promise.reject(
          new HostInvokeError({
            extensionId: id,
            reason: "Payload must be JSON",
          }),
        );
      }
      const invokeId = entry.nextInvoke++;
      const proc = entry.proc;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          entry.invokes.delete(invokeId);
          reject(
            new HostInvokeError({
              extensionId: id,
              reason: `Invocation exceeded ${limits.invokeTimeoutMs} ms`,
            }),
          );
          dispatch(entry, {
            type: "resource_exceeded",
            reason: "Invocation time limit exceeded",
          });
        }, limits.invokeTimeoutMs);
        entry.invokes.set(invokeId, { resolve, reject, timer });
        signal?.addEventListener(
          "abort",
          () => {
            const pending = entry.invokes.get(invokeId);
            if (!pending) return;
            entry.invokes.delete(invokeId);
            clearTimeout(pending.timer);
            reject(refused(entry, "Aborted"));
          },
          { once: true },
        );
        const stdin = proc.stdin as import("bun").FileSink;
        stdin.write(
          encodeLine({ t: "invoke", id: invokeId, name, payload: text }),
        );
        stdin.flush();
      });
    },
    async stop(
      id: string,
      signal?: AbortSignal,
    ): Promise<HostExtensionSnapshot> {
      const entry = lookup(id);
      dispatch(entry, { type: "stop" });
      return waitFor(entry, (phase) => phase !== "stopping", signal);
    },
    revoke(id: string): HostExtensionSnapshot {
      const entry = lookup(id);
      dispatch(entry, { type: "revoke" });
      return snapshot(entry);
    },
    uninstall(id: string): HostExtensionSnapshot {
      const entry = lookup(id);
      dispatch(entry, { type: "uninstall" });
      entries.delete(id);
      return snapshot(entry);
    },
    updateGrants(id: string, grant: HostGrant): HostExtensionSnapshot {
      const entry = lookup(id);
      if (!dispatch(entry, { type: "update_grants", grant }))
        throw refused(entry);
      return snapshot(entry);
    },
    status(id: string): HostExtensionSnapshot {
      return snapshot(lookup(id));
    },
    waitFor(
      id: string,
      phases: readonly HostExtensionPhase[],
      signal?: AbortSignal,
    ) {
      return waitFor(lookup(id), (phase) => phases.includes(phase), signal);
    },
    close(): void {
      closed = true;
      for (const entry of entries.values()) {
        discardProcess(entry);
        rejectInvokes(entry);
      }
    },
  };
}

export type HostSupervisorCore = ReturnType<typeof createHostSupervisor>;

import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { boundedLineReader, encodeLine } from "@codecast/ext-runner/isolation";
import * as Data from "effect/Data";
import { scrubHostEnv, type HostGrant } from "./host-capabilities";
import {
  readCapped,
  serveHostCall,
  type HostAdapters,
  type HostLimits,
  DEFAULT_HOST_LIMITS,
} from "./host-calls";
import type { HostChildMessage, HostChildStart } from "./host-protocol";

export {
  DEFAULT_HOST_LIMITS,
  type HostAdapters,
  type HostCodecastCall,
  type HostFetch,
  type HostLimits,
} from "./host-calls";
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

export class HostClosedError extends Data.TaggedError("HostClosedError")<{
  readonly extensionId: string;
}> {}

export type HostSupervisorError =
  | HostRefusedError
  | HostUnknownExtensionError
  | HostInvokeError
  | HostClosedError;

export type HostSupervisorOptions = {
  readonly machineId: string;
  readonly adapters?: HostAdapters;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly limits?: Partial<HostLimits>;
  readonly crashLoop?: Partial<CrashLoopPolicy>;
  readonly onLog?: (extensionId: string, text: string) => void;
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
  killTimer?: ReturnType<typeof setTimeout>;
  invokes: Map<number, Pending>;
  operations: Set<() => void>;
  activeCalls: number;
  nextInvoke: number;
  waiters: Set<() => void>;
  logs: string[];
};

const CHILD_PATH = fileURLToPath(new URL("./host-child.ts", import.meta.url));
const LOG_LIMIT = 200;

export function hostSpawnSpec(
  env: Readonly<Record<string, string | undefined>>,
) {
  return {
    cmd: [process.execPath, CHILD_PATH] as const,
    env: scrubHostEnv(env),
    cwd: tmpdir(),
  };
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

  const refused = (entry: Entry, reason?: string): HostSupervisorError =>
    closed
      ? new HostClosedError({ extensionId: entry.id })
      : new HostRefusedError({
          extensionId: entry.id,
          phase: entry.state.phase,
          reason:
            reason ?? entry.state.reason ?? `Extension is ${entry.state.phase}`,
        });

  const cancelOperations = (entry: Entry) => {
    for (const cancel of [...entry.operations]) cancel();
    entry.operations.clear();
  };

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
    clearTimeout(entry.killTimer);
    entry.proc = undefined;
    entry.generation++;
    cancelOperations(entry);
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
        cancelOperations(entry);
        const proc = entry.proc;
        if (proc) {
          proc.kill("SIGTERM");
          entry.killTimer = setTimeout(
            () => proc.kill("SIGKILL"),
            limits.stopGraceMs,
          );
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
    const read = boundedLineReader(
      limits.maxMessageBytes,
      (line) => {
        if (entry.generation !== generation) return;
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
      },
      () => {
        if (entry.generation !== generation) return;
        dispatch(entry, {
          type: "resource_exceeded",
          reason: "Message exceeded size limit",
        });
      },
    );
    const stderr = readCapped(
      proc.stderr as ReadableStream<Uint8Array>,
      4096,
    ).catch(() => "");
    (async () => {
      for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
        if (entry.generation !== generation || !read(chunk)) return;
      }
    })()
      .catch(() => {})
      .finally(async () => {
        const code = await proc.exited;
        if (entry.generation !== generation) return;
        clearTimeout(entry.heartbeat);
        clearTimeout(entry.killTimer);
        entry.proc = undefined;
        cancelOperations(entry);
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
      turnTimeoutMs: limits.turnTimeoutMs,
      maxGuestMemoryBytes: limits.maxGuestMemoryBytes,
      now: Date.now(),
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
      case "exceeded":
        dispatch(entry, {
          type: "resource_exceeded",
          reason: String(message.reason),
        });
        return;
      case "log":
        entry.logs.push(message.text);
        options.onLog?.(entry.id, message.text);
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
        const reply = (ok: boolean, body: string) =>
          send({ t: "reply", id: message.id, ok, body });
        if (entry.activeCalls >= limits.maxConcurrentCalls) {
          reply(
            false,
            `Too many concurrent capability calls (limit ${limits.maxConcurrentCalls})`,
          );
          return;
        }
        entry.activeCalls++;
        const abort = new AbortController();
        const cancel = () => abort.abort();
        entry.operations.add(cancel);
        serve(entry, message.method, message.args, abort.signal)
          .then(
            (body) => reply(true, body),
            (error: unknown) =>
              reply(
                false,
                error instanceof Error
                  ? error.message
                  : "Capability call failed",
              ),
          )
          .finally(() => {
            entry.activeCalls--;
            entry.operations.delete(cancel);
          });
        return;
      }
    }
  }

  const serve = (
    entry: Entry,
    method: string,
    argsText: string,
    signal: AbortSignal,
  ): Promise<string> => {
    const phase = entry.state.phase;
    if (phase !== "running" && phase !== "degraded")
      return Promise.reject(new Error(`Extension is ${phase}`));
    const grant = entry.state.grant;
    if (!grant) return Promise.reject(new Error("Extension has no grant"));
    return serveHostCall(
      {
        extensionId: entry.id,
        grant,
        machineId: options.machineId,
        env,
        limits,
        adapters,
      },
      method,
      argsText,
      signal,
    );
  };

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
        if (closed || signal?.aborted) {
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
      if (closed) throw new HostClosedError({ extensionId: spec.id });
      const existing = entries.get(spec.id);
      const entry: Entry = existing ?? {
        id: spec.id,
        source: spec.source,
        state: initialHostExtension(crashLoop),
        generation: 0,
        invokes: new Map(),
        operations: new Set(),
        activeCalls: 0,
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
      if (closed) throw refused(entry);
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
      if (
        closed ||
        (phase !== "running" && phase !== "degraded") ||
        !entry.proc
      )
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
          encodeLine({
            t: "invoke",
            id: invokeId,
            name,
            payload: text,
            now: Date.now(),
          }),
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
        for (const waiter of [...entry.waiters]) waiter();
      }
    },
  };
}

export type HostSupervisorCore = ReturnType<typeof createHostSupervisor>;

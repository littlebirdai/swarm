import {
  validProbePayload,
  validProbeResult,
  type ProbePayload,
  type ProbeResult,
} from "./probe-validate.js";

const PROBE_SCRUBBED_ENV_RE =
  /^(?:CLAUDECODE|CLAUDE_CODE_ENTRYPOINT|CLAUDE_CODE_CHILD_SESSION|CLAUDE_CODE_SESSION_ID|CODECAST_SDK_SESSION|CODEX_THREAD_ID|CODEX_SESSION_ID|CODECAST_SESSION_ID|CLAUDE_SESSION_ID|XPC_SERVICE_NAME|NODE_OPTIONS|BUN_OPTIONS|CONVEX_DEPLOY_KEY|CODECAST_AUTH_TOKEN)$/;

function probeWorkerEnv(
  env: NodeJS.ProcessEnv,
  parentPid: number,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const k of Object.keys(out)) {
    if (PROBE_SCRUBBED_ENV_RE.test(k)) delete out[k];
  }
  out.CODECAST_WORKER = "1";
  out.CODECAST_WORKER_PARENT_PID = String(parentPid);
  return out;
}

const PROTOCOL_VERSION = 1;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_INFLIGHT = 4;
const MAX_DEADLINE_MS = 60_000;

type ProbeFrame = {
  v: 1;
  kind: "probe";
  type: "request" | "result" | "error" | "heartbeat" | "cancel";
  id?: string;
  operation?: "ping" | "read";
  payload?: unknown;
  deadline?: number;
  result?: unknown;
  error?: string;
  pid?: number;
};

function validateProbeFrame(value: unknown): asserts value is ProbeFrame {
  const f = value as ProbeFrame;
  if (
    !f ||
    typeof f !== "object" ||
    Array.isArray(f) ||
    f.v !== PROTOCOL_VERSION ||
    f.kind !== "probe"
  )
    throw new Error("invalid worker envelope");
  const keys = {
    request: ["id", "operation", "payload", "deadline"],
    result: ["id", "operation", "result"],
    error: ["id", "error"],
    heartbeat: ["pid"],
    cancel: ["id"],
  }[f.type];
  if (
    !keys ||
    Object.keys(f).some((k) => !["v", "kind", "type", ...keys].includes(k))
  )
    throw new Error("invalid worker frame");
  if (f.type === "heartbeat") {
    if (!Number.isSafeInteger(f.pid) || f.pid! <= 1)
      throw new Error("invalid heartbeat");
    return;
  }
  if (typeof f.id !== "string" || !/^[a-zA-Z0-9_-]{1,96}$/.test(f.id))
    throw new Error("invalid correlation id");
  if (f.type === "request" || f.type === "result") {
    if (f.operation !== "ping" && f.operation !== "read")
      throw new Error("invalid worker operation");
  }
  if (f.type === "request") {
    if (!Number.isSafeInteger(f.deadline) || f.deadline! <= 0)
      throw new Error("invalid deadline");
    if (
      f.operation === "read"
        ? !validProbePayload(f.payload)
        : f.payload !== null
    )
      throw new Error("invalid worker payload");
  }
  if (f.type === "result") {
    if (
      f.operation === "read" ? !validProbeResult(f.result) : f.result !== "pong"
    )
      throw new Error("invalid worker result");
  }
  if (
    f.type === "error" &&
    !["deadline", "cancelled", "busy", "operation_failed"].includes(
      f.error ?? "",
    )
  )
    throw new Error("invalid worker error");
}

function encodeProbeFrame(frame: ProbeFrame): string {
  validateProbeFrame(frame);
  const line = JSON.stringify(frame) + "\n";
  if (Buffer.byteLength(line) > MAX_FRAME_BYTES)
    throw new Error("worker frame too large");
  return line;
}

class ProbeFrameDecoder {
  private chunks: Uint8Array[] = [];
  private size = 0;
  private decoder = new TextDecoder("utf-8", { fatal: true });
  push(chunk: Uint8Array): ProbeFrame[] {
    const frames: ProbeFrame[] = [];
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] !== 10) continue;
      this.append(chunk.subarray(start, i + 1));
      const merged = new Uint8Array(this.size);
      let offset = 0;
      for (const part of this.chunks) {
        merged.set(part, offset);
        offset += part.length;
      }
      const line = this.decoder.decode(merged);
      this.chunks = [];
      this.size = 0;
      const frame: unknown = JSON.parse(line);
      validateProbeFrame(frame);
      frames.push(frame);
      start = i + 1;
    }
    if (start < chunk.length) this.append(chunk.subarray(start));
    return frames;
  }
  private append(chunk: Uint8Array) {
    this.size += chunk.length;
    if (this.size > MAX_FRAME_BYTES) throw new Error("worker frame too large");
    this.chunks.push(chunk.slice());
  }
}

async function runBunProbe(
  command: string,
  payload: ProbePayload,
  timeoutMs: number,
  parent: number,
): Promise<{ result?: ProbeResult; killed?: boolean }> {
  const env = probeWorkerEnv(payload.options.env ?? process.env, parent);
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn([command, ...payload.args], {
      cwd: payload.options.cwd,
      env: env as Record<string, string>,
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    return {
      result: {
        status: null,
        signal: null,
        killed: false,
        stdout: "",
        stderr:
          payload.operation === "keychain" ? "" : String(err.message ?? ""),
        ...(typeof err.code === "string" ? { code: err.code } : {}),
      },
    };
  }
  let killed = false;
  const killSig = (payload.options.killSignal ?? "SIGTERM") as NodeJS.Signals;
  const timer = setTimeout(() => {
    killed = true;
    try {
      proc.kill(killSig);
    } catch {}
  }, timeoutMs);
  try {
    const [stdoutText, stderrText, exitCode] = await Promise.all([
      new Response(proc.stdout as ReadableStream).text(),
      new Response(proc.stderr as ReadableStream).text(),
      proc.exited,
    ]);
    if (killed) return { killed: true };
    const maxBuffer = payload.options.maxBuffer ?? 1024 * 1024;
    if (
      Buffer.byteLength(stdoutText) > maxBuffer ||
      Buffer.byteLength(stderrText) > maxBuffer
    ) {
      return {
        result: {
          status: null,
          signal: null,
          killed: false,
          stdout: "",
          stderr: "",
          code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
        },
      };
    }
    const signal = proc.signalCode ?? null;
    const secretFailure = payload.operation === "keychain" && exitCode !== 0;
    return {
      result: {
        status: signal ? null : exitCode,
        signal,
        killed: false,
        stdout: secretFailure ? "" : stdoutText,
        stderr: payload.operation === "keychain" ? "" : stderrText,
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

export function runProbeWorker(): void {
  if (
    process.platform === "win32" ||
    Number(process.env.CODECAST_WORKER_PARENT_PID) !== process.ppid ||
    process.ppid <= 1
  ) {
    process.exit(64);
  }
  process.env.CODECAST_WORKER = "1";
  const parent = process.ppid;
  const decoder = new ProbeFrameDecoder();
  const inflight = new Set<string>();
  const seen = new Set<string>();
  let idleGcTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleIdleGc = () => {
    if (idleGcTimer) clearTimeout(idleGcTimer);
    idleGcTimer = setTimeout(() => {
      idleGcTimer = undefined;
      if (inflight.size === 0 && typeof Bun !== "undefined") {
        Bun.gc(true);
      }
    }, 150);
    idleGcTimer.unref?.();
  };
  const finish = () => {
    try {
      process.kill(-process.pid, "SIGKILL");
    } catch {
      process.exit(0);
    }
  };
  const useBunNative = typeof Bun !== "undefined";
  const send = (frame: ProbeFrame) => {
    try {
      const encoded = encodeProbeFrame(frame);
      if (useBunNative) {
        void Bun.write(Bun.stdout, encoded).catch(finish);
      } else {
        if (process.stdout.writableLength > 2 * MAX_FRAME_BYTES)
          return finish();
        process.stdout.write(encoded);
      }
    } catch {
      finish();
    }
  };
  const heartbeat = () =>
    send({
      v: 1,
      kind: "probe",
      type: "heartbeat",
      pid: process.pid,
    });
  process.on("SIGTERM", finish);
  process.on("SIGINT", finish);
  setInterval(() => {
    if (process.ppid !== parent) finish();
  }, 250).unref();
  setInterval(heartbeat, 1000).unref();
  heartbeat();

  const onChunk = (chunk: Uint8Array) => {
    try {
      for (const frame of decoder.push(chunk)) {
        if (frame.type === "cancel") {
          if (inflight.has(frame.id!)) finish();
          continue;
        }
        if (frame.type !== "request" || seen.has(frame.id!))
          throw new Error("invalid request");
        if (seen.size >= 4096) seen.delete(seen.values().next().value!);
        seen.add(frame.id!);
        const remaining = frame.deadline! - Date.now();
        if (remaining <= 0 || remaining > MAX_DEADLINE_MS) {
          send({
            v: 1,
            kind: "probe",
            type: "error",
            id: frame.id,
            error: "deadline",
          });
          continue;
        }
        if (inflight.size >= MAX_INFLIGHT) {
          send({
            v: 1,
            kind: "probe",
            type: "error",
            id: frame.id,
            error: "busy",
          });
          continue;
        }
        if (frame.operation === "ping") {
          send({
            v: 1,
            kind: "probe",
            type: "result",
            id: frame.id,
            operation: "ping",
            result: "pong",
          });
          continue;
        }
        const payload = frame.payload as ProbePayload;
        inflight.add(frame.id!);
        const deadline = setTimeout(finish, remaining);
        const command =
          payload.operation === "keychain" ? "security" : payload.operation;
        const timeoutMs = Math.min(
          payload.options.timeout ?? remaining,
          remaining,
        );
        if (useBunNative) {
          void runBunProbe(command, payload, timeoutMs, parent)
            .then(({ result, killed }) => {
              clearTimeout(deadline);
              inflight.delete(frame.id!);
              if (killed || Date.now() >= frame.deadline!) return finish();
              if (!result) return finish();
              send({
                v: 1,
                kind: "probe",
                type: "result",
                id: frame.id,
                operation: "read",
                result,
              });
              scheduleIdleGc();
            })
            .catch(() => {
              clearTimeout(deadline);
              inflight.delete(frame.id!);
              finish();
            });
        } else {
          void import("../proc.js").then(({ execFile }) => {
            execFile(
              command,
              payload.args,
              {
                ...payload.options,
                encoding: "utf8",
                timeout: timeoutMs,
                env: probeWorkerEnv(payload.options.env ?? process.env, parent),
                killSignal: payload.options.killSignal as
                  | NodeJS.Signals
                  | undefined,
              },
              (error, stdout, stderr) => {
                clearTimeout(deadline);
                inflight.delete(frame.id!);
                if (Date.now() >= frame.deadline!) return finish();
                const e = error as
                  | (Error & {
                      code?: number | string;
                      signal?: NodeJS.Signals;
                      killed?: boolean;
                    })
                  | null;
                if (e?.killed) return finish();
                const secretFailure = payload.operation === "keychain" && !!e;
                const result: ProbeResult = {
                  status: e ? (typeof e.code === "number" ? e.code : null) : 0,
                  signal: e?.signal ?? null,
                  killed: !!e?.killed,
                  stdout: secretFailure ? "" : String(stdout ?? ""),
                  stderr:
                    payload.operation === "keychain"
                      ? ""
                      : String(stderr ?? ""),
                  ...(typeof e?.code === "string" ? { code: e.code } : {}),
                };
                send({
                  v: 1,
                  kind: "probe",
                  type: "result",
                  id: frame.id,
                  operation: "read",
                  result,
                });
              },
            );
          });
        }
      }
    } catch {
      finish();
    }
  };

  if (useBunNative) {
    const reader = Bun.stdin.stream().getReader();
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return finish();
          if (value) onChunk(value);
        }
      } catch {
        finish();
      }
    })();
  } else {
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
    process.stdout.on("error", finish);
    process.stdin.on("data", onChunk);
  }
}

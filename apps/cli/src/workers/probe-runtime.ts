import { type ProbePayload, type ProbeResult } from "./probe-validate.js";
import {
  FrameDecoder,
  encodeFrame,
  MAX_INFLIGHT,
  type WorkerFrame,
} from "./protocol.js";
import { killWindowsTree } from "../proc.js";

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

async function readProbeOutput(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  maxBytes: number,
): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    bytes += value.byteLength;
    if (bytes > maxBytes) throw new Error("ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
    text += decoder.decode(value, { stream: true });
  }
}

async function runBunProbe(
  command: string,
  payload: ProbePayload,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<{ result?: ProbeResult; killed?: boolean }> {
  const env = probeWorkerEnv(payload.options.env ?? process.env, process.pid);
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn([command, ...payload.args], {
      cwd: payload.options.cwd,
      env: env as Record<string, string>,
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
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
  const stdout = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  const stderr = (proc.stderr as ReadableStream<Uint8Array>).getReader();
  let killed = false;
  const kill = () => {
    if (killed) return;
    killed = true;
    if (process.platform === "win32") killWindowsTree(proc.pid);
    else {
      try {
        proc.kill("SIGKILL");
      } catch {}
    }
    void stdout.cancel().catch(() => {});
    void stderr.cancel().catch(() => {});
  };
  const timer = setTimeout(kill, timeoutMs);
  signal.addEventListener("abort", kill, { once: true });
  try {
    const limit = payload.options.maxBuffer ?? 1024 * 1024;
    const [stdoutText, stderrText, exitCode] = await Promise.all([
      readProbeOutput(stdout, limit),
      readProbeOutput(stderr, limit),
      proc.exited,
    ]);
    if (killed) return { killed: true };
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
  } catch (error) {
    if (killed) return { killed: true };
    kill();
    if (
      !(error instanceof Error) ||
      error.message !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
    )
      throw error;
    return {
      result: {
        status: null,
        signal: null,
        killed: false,
        stdout: "",
        stderr: "",
        code: error.message,
      },
    };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", kill);
  }
}

export function runProbeWorker(): void {
  process.env.CODECAST_WORKER = "1";
  const decoder = new FrameDecoder();
  const inflight = new Map<string, AbortController>();
  const send = (frame: WorkerFrame) => {
    void Bun.write(Bun.stdout, encodeFrame(frame)).catch(finish);
  };
  const finish = () => {
    for (const controller of inflight.values()) controller.abort();
    if (process.platform !== "win32") {
      try {
        process.kill(-process.pid, "SIGKILL");
      } catch {}
    }
    process.exit(0);
  };
  const heartbeat = () =>
    send({ v: 1, kind: "probe", type: "heartbeat", pid: process.pid });
  process.on("SIGTERM", finish);
  process.on("SIGINT", finish);
  setInterval(heartbeat, 1_000).unref();
  heartbeat();

  const reader = Bun.stdin.stream().getReader();
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return finish();
        for (const frame of decoder.push(value)) {
          const id = frame.id!;
          if (frame.type === "cancel") {
            inflight.get(id)?.abort();
            continue;
          }
          if (frame.type !== "request" || inflight.has(id)) return finish();
          const fail = (error: string) =>
            send({ v: 1, kind: "probe", type: "error", id, error });
          if (inflight.size >= MAX_INFLIGHT) {
            fail("busy");
            continue;
          }
          if (frame.operation === "ping") {
            send({
              v: 1,
              kind: "probe",
              type: "result",
              id,
              operation: "ping",
              result: "pong",
            });
            continue;
          }
          const payload = frame.payload as ProbePayload;
          const controller = new AbortController();
          inflight.set(id, controller);
          const command =
            payload.operation === "keychain" ? "security" : payload.operation;
          const budget = Math.max(1, frame.budgetMs! - 250);
          void runBunProbe(
            command,
            payload,
            Math.min(payload.options.timeout ?? budget, budget),
            controller.signal,
          )
            .then(({ result, killed }) => {
              if (controller.signal.aborted) fail("cancelled");
              else if (killed) fail("deadline");
              else
                send({
                  v: 1,
                  kind: "probe",
                  type: "result",
                  id,
                  operation: "read",
                  result,
                });
            })
            .catch(() => fail("operation_failed"))
            .finally(() => inflight.delete(id));
        }
      }
    } catch {
      process.stderr.write("probe protocol rejected\n");
      finish();
    }
  })();
}

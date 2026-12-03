import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { encodeLine } from "./ndjson";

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

export type WorkerListener = {
  readonly chunk: (chunk: Uint8Array) => void;
  readonly exit: (code: number) => void;
};

export type SandboxWorker = {
  readonly pid: number;
  readonly runs: number;
  readonly alive: boolean;
  readonly stderr: string;
  readonly exited: Promise<number>;
  begin(listener: WorkerListener): void;
  detach(): void;
  send(message: unknown): boolean;
  kill(): void;
};

function spawnWorker(
  spec: SandboxSpawnSpec,
  gone: (worker: SandboxWorker) => void,
): SandboxWorker {
  const proc = Bun.spawn([...spec.cmd], {
    env: spec.env,
    cwd: spec.cwd,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  let listener: WorkerListener | undefined;
  let alive = true;
  let runs = 0;
  let stderr = "";
  const worker: SandboxWorker = {
    pid: proc.pid,
    exited: proc.exited,
    get runs() {
      return runs;
    },
    get alive() {
      return alive;
    },
    get stderr() {
      return stderr;
    },
    begin(next) {
      runs += 1;
      listener = next;
    },
    detach() {
      listener = undefined;
    },
    send(message) {
      if (!alive) return false;
      try {
        proc.stdin.write(encodeLine(message));
        proc.stdin.flush();
        return true;
      } catch {
        return false;
      }
    },
    kill() {
      if (!alive) return;
      alive = false;
      proc.kill("SIGKILL");
    },
  };
  (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of proc.stderr) {
      if (stderr.length < STDERR_LIMIT)
        stderr += decoder.decode(chunk, { stream: true });
    }
  })().catch(() => {});
  (async () => {
    for await (const chunk of proc.stdout) {
      if (!listener) {
        worker.kill();
        return;
      }
      listener.chunk(chunk);
    }
  })()
    .catch(() => {})
    .finally(async () => {
      const code = await proc.exited;
      alive = false;
      gone(worker);
      listener?.exit(code);
    });
  return worker;
}

export type WorkerPoolOptions = {
  readonly spec: SandboxSpawnSpec;
  readonly maxRunsPerWorker: number;
};

export type WorkerPoolStats = {
  readonly idleWorkers: number;
  readonly workerPids: readonly number[];
  readonly spawnedWorkers: number;
};

export type WorkerPool = {
  acquire(): SandboxWorker;
  release(worker: SandboxWorker, reusable: boolean): void;
  stats(): WorkerPoolStats;
  close(): Promise<void>;
};

export function makeWorkerPool(options: WorkerPoolOptions): WorkerPool {
  const idle: SandboxWorker[] = [];
  const all = new Set<SandboxWorker>();
  let spawned = 0;
  let closed = false;
  const gone = (worker: SandboxWorker) => {
    all.delete(worker);
    const index = idle.indexOf(worker);
    if (index >= 0) idle.splice(index, 1);
  };
  return {
    acquire() {
      if (closed) throw new Error("Worker pool is closed");
      for (let worker = idle.pop(); worker; worker = idle.pop()) {
        if (worker.alive) return worker;
      }
      const worker = spawnWorker(options.spec, gone);
      spawned += 1;
      all.add(worker);
      return worker;
    },
    release(worker, reusable) {
      worker.detach();
      if (
        reusable &&
        !closed &&
        worker.alive &&
        worker.runs < options.maxRunsPerWorker
      )
        idle.push(worker);
      else worker.kill();
    },
    stats() {
      return {
        idleWorkers: idle.length,
        workerPids: [...all].map((worker) => worker.pid),
        spawnedWorkers: spawned,
      };
    },
    async close() {
      closed = true;
      idle.length = 0;
      const workers = [...all];
      for (const worker of workers) worker.kill();
      await Promise.all(workers.map((worker) => worker.exited));
    },
  };
}

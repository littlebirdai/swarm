import { heapStats } from "bun:jsc";
import {
  DEFAULT_WORKER_POOL_CONFIG,
  type WorkerMessage,
} from "@codecast/edge-supervisor/worker-pool-types";
import {
  decodeWorkerBody,
  encodeWorkerBody,
  type PoolInboundMessage,
} from "./workers/pool-wire.js";
import type { KnownValue } from "./known-value-redaction.js";
import type { PreparationMessage } from "./messagePreparation.js";
import { validIngestJob } from "./workers/ingestTypes.js";
import { validScanPayload } from "./workers/scanTypes.js";
import type { ScanJob, ScanRow } from "./workers/scanTypes.js";

type Request = Extract<PoolInboundMessage, { type: "request" }>;
type ScanRequest =
  | { action: "open"; job: ScanJob }
  | { action: "next" | "close"; cursor: string; seq: number };
type Cursor = {
  iterator: AsyncGenerator<ScanRow[]>;
  seq: number;
  lastJob: string;
};
type Job = { abort: AbortController; done: Promise<void> };

const scope = self as unknown as {
  onmessage: (event: MessageEvent<PoolInboundMessage>) => void;
  onmessageerror: () => void;
  postMessage(message: WorkerMessage): void;
  close(): void;
};
const limits = DEFAULT_WORKER_POOL_CONFIG;
const scans = new Map<string, Cursor>();
const running = new Map<string, Job>();
let version = -1;
let retainedBytes = 0;
let refresh = Promise.resolve();
let idleGc: ReturnType<typeof setTimeout> | undefined;

function send(message: WorkerMessage): void {
  scope.postMessage(message);
}

function fatal(reason: string): void {
  send({ type: "fatal", reason });
  scope.close();
}

function collectWhenIdle(): void {
  if (idleGc) clearTimeout(idleGc);
  idleGc = setTimeout(() => {
    if (running.size) return;
    Bun.gc(true);
    const stats = heapStats();
    retainedBytes = stats.heapCapacity + stats.extraMemorySize;
  }, 500);
  idleGc.unref();
}

async function closeCursor(id: string): Promise<void> {
  const cursor = scans.get(id);
  if (!cursor) return;
  scans.delete(id);
  await cursor.iterator.return(undefined);
}

async function closeJobCursor(jobId: string): Promise<void> {
  const match = [...scans].find(([, cursor]) => cursor.lastJob === jobId);
  if (match) await closeCursor(match[0]);
}

async function scan(
  request: Request,
  payload: ScanRequest,
  signal: AbortSignal,
) {
  const id = payload.action === "open" ? request.id : payload.cursor;
  if (payload.action === "open") {
    const { scanPages } = await import("./workers/scanJobs.js");
    signal.throwIfAborted();
    if (scans.size >= limits.maxOpenCursors) throw new Error("cursor_limit");
    scans.set(id, {
      iterator: scanPages(payload.job),
      seq: -1,
      lastJob: request.id,
    });
  }
  const cursor = scans.get(id);
  const seq = payload.action === "open" ? 0 : payload.seq;
  const page = {
    cursor: id,
    incarnation: request.incarnation,
    generation: request.generation,
    seq,
  };
  if (payload.action === "close" && !cursor)
    return { ...page, rows: [], done: true };
  if (!cursor) throw new Error("cursor_unknown");
  if (cursor.seq + 1 !== seq) throw new Error("cursor_sequence");
  cursor.seq = seq;
  cursor.lastJob = request.id;
  if (payload.action === "close") {
    await closeCursor(id);
    return { ...page, rows: [], done: true };
  }
  try {
    const result = await cursor.iterator.next();
    signal.throwIfAborted();
    if (result.done) scans.delete(id);
    return {
      ...page,
      rows: result.done ? [] : result.value,
      done: !!result.done,
    };
  } catch (error) {
    await closeCursor(id);
    throw error;
  }
}

async function run(request: Request, payload: unknown, signal: AbortSignal) {
  switch (request.operation) {
    case "ping":
      return "pong";
    case "scan":
      if (!validScanPayload(payload)) throw new Error("invalid scan request");
      return scan(request, payload, signal);
    case "ingestDirect": {
      const { readIngestJob } = await import("./workers/ingest-jobs.js");
      if (!validIngestJob(payload)) throw new Error("invalid ingest request");
      return readIngestJob(payload, () => signal.throwIfAborted());
    }
    case "prepareBatch": {
      const { finishPreparationMessage } =
        await import("./messagePreparation.js");
      const { messages } = payload as { messages: PreparationMessage[] };
      const wire = messages.map((message) => {
        signal.throwIfAborted();
        return finishPreparationMessage(message);
      });
      return {
        messages: wire,
        bytes: wire.map((message) =>
          Buffer.byteLength(JSON.stringify(message)),
        ),
      };
    }
  }
}

const workerCodes = new Set([
  "cursor_limit",
  "cursor_unknown",
  "cursor_sequence",
]);
async function runRequest(
  request: Request,
  payload: unknown,
  abort: AbortController,
): Promise<void> {
  const { id } = request;
  let failureCode: string | undefined;
  const deadline = performance.now() + Math.max(1, request.budgetMs - 250);
  const timer = setTimeout(
    () => {
      failureCode = "deadline";
      abort.abort();
    },
    Math.max(1, request.budgetMs - 250),
  );
  const fail = (code: string) =>
    send({ type: "error", id, code, openCursors: scans.size });
  try {
    if (request.requiredRedactionVersion > version) {
      fail("redaction_not_ready");
      return;
    }
    const result = await run(request, payload, abort.signal);
    abort.signal.throwIfAborted();
    if (performance.now() >= deadline) {
      failureCode = "deadline";
      await closeJobCursor(id);
      fail(failureCode);
      return;
    }
    let body: SharedArrayBuffer;
    try {
      body = encodeWorkerBody(result);
    } catch {
      await closeJobCursor(id);
      fail("result_not_cloneable");
      return;
    }
    if (body.byteLength > limits.maxFrameBytes) {
      await closeJobCursor(id);
      fail("result_too_large");
      return;
    }
    send({ type: "result", id, body, openCursors: scans.size });
  } catch (error) {
    const code =
      failureCode ??
      (abort.signal.aborted
        ? "cancelled"
        : error instanceof Error && workerCodes.has(error.message)
          ? error.message
          : "operation_failed");
    if (failureCode === "deadline" || abort.signal.aborted)
      await closeJobCursor(id);
    fail(code);
  } finally {
    clearTimeout(timer);
    running.delete(id);
    collectWhenIdle();
  }
}

scope.onmessage = ({ data: message }) => {
  if (message.type === "redaction") {
    refresh = refresh
      .then(async () => {
        const { installWorkerKnownValues } =
          await import("./known-value-redaction.js");
        const values = message.body.byteLength
          ? (decodeWorkerBody(message.body) as KnownValue[])
          : [];
        installWorkerKnownValues(values);
        version = message.version;
        send({ type: "redactionAck", version });
      })
      .catch(() => fatal("worker snapshot failed"));
    return;
  }
  if (message.type === "cancel") {
    const job = running.get(message.id);
    job?.abort.abort();
    void Promise.resolve(job?.done)
      .then(async () => {
        await closeJobCursor(message.id);
        send({ type: "cancelAck", id: message.id, openCursors: scans.size });
      })
      .catch(() => fatal("worker cancellation cleanup failed"));
    return;
  }
  let payload: unknown;
  try {
    payload = decodeWorkerBody(message.body);
  } catch {
    fatal("worker request body could not be decoded");
    return;
  }
  const abort = new AbortController();
  const done = Promise.resolve().then(() =>
    runRequest(message, payload, abort),
  );
  running.set(message.id, { abort, done });
};

scope.onmessageerror = () =>
  fatal("worker request envelope could not be decoded");
const initial = Bun.argv.at(-1);
const generation = Number(initial);
send({
  type: "ready",
  generation: Number.isSafeInteger(generation) ? generation : 0,
});
setInterval(
  () => send({ type: "heartbeat", openCursors: scans.size, retainedBytes }),
  limits.heartbeatIntervalMs,
).unref();
collectWhenIdle();

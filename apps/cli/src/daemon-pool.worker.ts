import type {
  PreparationMessage,
  PreparationOrigin,
} from "./messagePreparation.js";
import type { IngestJob, IngestPayload } from "./workers/ingestTypes.js";
import type { MessagesSdkPayload } from "./workers/messagesSdkTypes.js";
import type { PayloadCodecPayload } from "./workers/payloadCodecTypes.js";
import type { PreparationPayload } from "./workers/preparationTypes.js";
import type { ScanPayload, ScanRow } from "./workers/scanTypes.js";

const MAX_INFLIGHT = 4;

type InboundMessage =
  | {
      readonly type: "request";
      readonly id: string;
      readonly operation:
        | "ping"
        | "scan"
        | "ingest"
        | "ingestDirect"
        | "prepare"
        | "prepareBatch"
        | "messagesSdk"
        | "payloadCodec";
      readonly payload: unknown;
    }
  | { readonly type: "cancel"; readonly id: string };

type OutboundMessage =
  | { readonly type: "ready" }
  | { readonly type: "heartbeat" }
  | { readonly type: "result"; readonly id: string; readonly result: unknown }
  | { readonly type: "error"; readonly id: string; readonly error: string };

const workerScope = self as unknown as {
  postMessage(message: OutboundMessage): void;
  onmessage: ((event: MessageEvent<InboundMessage>) => void) | null;
};

let ingestsPromise:
  | Promise<import("./workers/ingestCursors.js").IngestCursors>
  | undefined;
let preparationsPromise:
  | Promise<import("./workers/preparationCursors.js").PreparationCursors>
  | undefined;
let messagesSdkPromise:
  | Promise<import("./workers/messagesSdkCursors.js").MessagesSdkCursors>
  | undefined;
let payloadCodecPromise:
  | Promise<import("./workers/payloadCodecCursors.js").PayloadCodecCursors>
  | undefined;
let scanPagesFnPromise:
  | Promise<typeof import("./workers/scanJobs.js").scanPages>
  | undefined;
let readIngestJobFnPromise:
  | Promise<typeof import("./workers/ingest-jobs.js").readIngestJob>
  | undefined;
let messagePrepModulePromise:
  | Promise<typeof import("./messagePreparation.js")>
  | undefined;

function getReadIngestJob() {
  return (readIngestJobFnPromise ??= import("./workers/ingest-jobs.js").then(
    ({ readIngestJob }) => readIngestJob,
  ));
}

function getMessagePreparation() {
  return (messagePrepModulePromise ??= import("./messagePreparation.js"));
}

function getIngests() {
  return (ingestsPromise ??= import("./workers/ingestCursors.js").then(
    ({ IngestCursors }) => new IngestCursors(),
  ));
}

function getPreparations() {
  return (preparationsPromise ??=
    import("./workers/preparationCursors.js").then(
      ({ PreparationCursors }) => new PreparationCursors(),
    ));
}

function getMessagesSdk() {
  return (messagesSdkPromise ??= import("./workers/messagesSdkCursors.js").then(
    ({ MessagesSdkCursors }) => new MessagesSdkCursors(),
  ));
}

function getPayloadCodec() {
  return (payloadCodecPromise ??=
    import("./workers/payloadCodecCursors.js").then(
      ({ PayloadCodecCursors }) => new PayloadCodecCursors(),
    ));
}

function getScanPages() {
  return (scanPagesFnPromise ??= import("./workers/scanJobs.js").then(
    ({ scanPages }) => scanPages,
  ));
}

const scans = new Map<
  string,
  {
    iterator: AsyncGenerator<ScanRow[]>;
    busy: boolean;
    timer?: ReturnType<typeof setTimeout>;
  }
>();

let activeRequests = 0;
let idleGcTimer: ReturnType<typeof setTimeout> | undefined;

function scheduleIdleGc(): void {
  if (idleGcTimer) clearTimeout(idleGcTimer);
  idleGcTimer = setTimeout(() => {
    idleGcTimer = undefined;
    if (activeRequests === 0 && scans.size === 0) {
      Bun.gc(true);
    }
  }, 500);
  idleGcTimer.unref?.();
}

function send(message: OutboundMessage): void {
  workerScope.postMessage(message);
}

const heartbeatTimer = setInterval(() => {
  send({ type: "heartbeat" });
}, 1000);
heartbeatTimer.unref?.();

async function handleRequest(
  id: string,
  operation: Extract<InboundMessage, { type: "request" }>["operation"],
  payload: unknown,
): Promise<unknown> {
  if (operation === "ping") return "pong";
  if (operation === "ingestDirect") {
    const readIngestJob = await getReadIngestJob();
    return await readIngestJob(payload as IngestJob);
  }
  if (operation === "prepareBatch") {
    const { beginMessagePreparation, finishPreparationMessage } =
      await getMessagePreparation();
    const { messages, origin } = payload as {
      messages: PreparationMessage[];
      origin: PreparationOrigin;
    };
    const begun = beginMessagePreparation(messages, origin);
    const wireMessages = begun.map(finishPreparationMessage);
    const bytes = wireMessages.map((msg) =>
      Buffer.byteLength(JSON.stringify(msg)),
    );
    return { messages: wireMessages, bytes };
  }
  if (operation === "ingest") {
    return await (await getIngests()).request(payload as IngestPayload, id);
  }
  if (operation === "prepare") {
    return await (
      await getPreparations()
    ).request(payload as PreparationPayload, id);
  }
  if (operation === "messagesSdk") {
    return await (
      await getMessagesSdk()
    ).request(payload as MessagesSdkPayload, id);
  }
  if (operation === "payloadCodec") {
    return await (
      await getPayloadCodec()
    ).request(payload as PayloadCodecPayload, id);
  }
  const scanPayload = payload as ScanPayload;
  const cursor = scanPayload.action === "open" ? id : scanPayload.cursor;
  if (scanPayload.action === "open" && scans.size < MAX_INFLIGHT) {
    const scanPages = await getScanPages();
    scans.set(cursor, {
      iterator: scanPages(scanPayload.job),
      busy: false,
    });
  }
  const scan = scans.get(cursor);
  if (!scan || scan.busy) {
    throw new Error("busy");
  }
  if (scan.timer) clearTimeout(scan.timer);
  scan.busy = true;
  try {
    const result =
      scanPayload.action === "close"
        ? await scan.iterator.return(undefined)
        : await scan.iterator.next();
    if (result.done) {
      scans.delete(cursor);
    } else {
      scan.timer = setTimeout(() => {
        scans.delete(cursor);
        void scan.iterator.return(undefined);
      }, 30_000);
    }
    return {
      cursor,
      rows: result.done ? [] : result.value,
      done: !!result.done,
    };
  } catch (error) {
    scans.delete(cursor);
    throw error;
  } finally {
    scan.busy = false;
  }
}

workerScope.onmessage = (event: MessageEvent<InboundMessage>) => {
  const message = event.data;
  if (!message || message.type !== "request") return;
  activeRequests++;
  if (idleGcTimer) {
    clearTimeout(idleGcTimer);
    idleGcTimer = undefined;
  }
  void handleRequest(message.id, message.operation, message.payload)
    .then(
      (result) => {
        send({ type: "result", id: message.id, result });
      },
      (error) => {
        const code =
          error instanceof Error && error.message === "busy"
            ? "busy"
            : "operation_failed";
        send({ type: "error", id: message.id, error: code });
      },
    )
    .finally(() => {
      activeRequests--;
      if (activeRequests === 0) scheduleIdleGc();
    });
};

send({ type: "ready" });

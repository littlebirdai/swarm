import { observeWorkerGenerations, scanWorkerHost } from "./bridge.js";
import { WorkerUnavailable } from "./worker-errors.js";
import { ScanCancelled, yieldScanBatch } from "../scanBatch.js";
import {
  validScanPage,
  type ScanJob,
  type ScanPage,
  type ScanRow,
} from "./scanTypes.js";
import type { WorkerPin } from "./pool-wire.js";

const permits = new Set<{ pin?: WorkerPin }>();
const waiters = new Set<() => void>();
function release(permit: { pin?: WorkerPin }): void {
  if (permits.delete(permit)) waiters.values().next().value?.();
}

observeWorkerGenerations((incarnation, generation) => {
  for (const permit of permits) {
    if (
      permit.pin?.incarnation === incarnation &&
      permit.pin.generation === generation
    )
      release(permit);
  }
});

async function acquire(
  signal: AbortSignal,
  limit: number,
): Promise<{ pin?: WorkerPin }> {
  while (permits.size >= limit) {
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const wake = () => {
        waiters.delete(wake);
        signal.removeEventListener("abort", abort);
        resolve();
      };
      const abort = () => {
        waiters.delete(wake);
        reject(signal.reason);
      };
      waiters.add(wake);
      signal.addEventListener("abort", abort, { once: true });
    });
  }
  signal.throwIfAborted();
  const permit = {};
  permits.add(permit);
  return permit;
}

export async function visitScan(
  job: ScanJob,
  visit: (rows: ScanRow[]) => void | Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  const host = scanWorkerHost();
  if (!host) throw new WorkerUnavailable("scan disabled");
  const { DEFAULT_WORKER_POOL_CONFIG: limits } = await import("./pool-wire.js");
  const deadline = performance.now() + limits.maxDeadlineMs;
  const admission = AbortSignal.timeout(limits.maxDeadlineMs);
  let permit: Awaited<ReturnType<typeof acquire>> | undefined;
  let cursor: ScanPage | undefined;
  let seq = 0;
  try {
    permit = await acquire(
      signal ? AbortSignal.any([admission, signal]) : admission,
      limits.maxOpenCursors * limits.poolSize,
    );
    do {
      if (signal?.aborted || host.state.closed)
        throw new ScanCancelled("scan stopped");
      const timeoutMs = cursor
        ? limits.maxDeadlineMs
        : Math.max(1, Math.ceil(deadline - performance.now()));
      const page = await host.request(
        "scan",
        cursor
          ? { action: "next", cursor: cursor.cursor, seq }
          : { action: "open", job },
        { timeoutMs, signal, pin: permit.pin },
      );
      if (
        !validScanPage(page) ||
        page.seq !== seq ||
        (cursor &&
          (page.cursor !== cursor.cursor ||
            page.incarnation !== cursor.incarnation ||
            page.generation !== cursor.generation))
      )
        throw new WorkerUnavailable("wrong scan cursor");
      seq++;
      permit.pin = {
        generation: page.generation,
        incarnation: page.incarnation,
      };
      cursor = page.done ? undefined : page;
      if (page.done) release(permit);
      if (signal?.aborted || host.state.closed)
        throw new ScanCancelled("scan stopped");
      await visit(page.rows);
      await yieldScanBatch();
    } while (cursor);
  } catch (error) {
    if (signal?.aborted || host.state.closed)
      throw new ScanCancelled("scan stopped");
    throw error;
  } finally {
    if (cursor && permit?.pin && !host.state.closed) {
      await host
        .request(
          "scan",
          { action: "close", cursor: cursor.cursor, seq },
          {
            timeoutMs: 1000,
            pin: permit.pin,
          },
        )
        .catch(() => {});
    }
    if (permit) release(permit);
  }
}

export async function collectScan(
  job: ScanJob,
  signal?: AbortSignal,
): Promise<ScanRow[]> {
  const rows: ScanRow[] = [];
  await visitScan(
    job,
    (batch) => {
      rows.push(...batch);
    },
    signal,
  );
  return rows;
}

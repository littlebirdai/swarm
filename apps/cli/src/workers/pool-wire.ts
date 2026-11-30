export { DEFAULT_WORKER_POOL_CONFIG } from "@codecast/edge-supervisor/worker-pool-types";
import { deserialize, serialize } from "bun:jsc";

export const encodeWorkerBody = (value: unknown): SharedArrayBuffer => {
  const body = serialize(value);
  if (!(body instanceof SharedArrayBuffer))
    throw new Error("expected a shared worker frame");
  return body;
};

export const decodeWorkerBody = (body: SharedArrayBuffer): unknown =>
  deserialize(new Uint8Array(body));

export type PoolOperation = "ping" | "scan" | "ingestDirect" | "prepareBatch";
export type WorkerPin = { incarnation: number; generation: number };

export type PoolInboundMessage =
  | (WorkerPin & {
      type: "request";
      id: string;
      operation: PoolOperation;
      body: SharedArrayBuffer;
      budgetMs: number;
      requiredRedactionVersion: number;
    })
  | { type: "cancel"; id: string }
  | { type: "redaction"; version: number; body: SharedArrayBuffer };

export function workerInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

import { v } from "convex/values";
import type { WorkerHealthFields } from "@codecast/machines/worker-health";

const status = v.union(
  v.literal("starting"),
  v.literal("ok"),
  v.literal("degraded"),
);

export const workerHealthValidators = {
  worker_pool_status: status,
  worker_pool_code: v.string(),
  worker_pool_retry_at: v.number(),
  probe_status: status,
  probe_code: v.string(),
  probe_retry_at: v.number(),
};

export function selectWorkerHealth(
  fields: WorkerHealthFields,
): WorkerHealthFields {
  return {
    worker_pool_status: fields.worker_pool_status,
    worker_pool_code: fields.worker_pool_code,
    worker_pool_retry_at: fields.worker_pool_retry_at,
    probe_status: fields.probe_status,
    probe_code: fields.probe_code,
    probe_retry_at: fields.probe_retry_at,
  };
}

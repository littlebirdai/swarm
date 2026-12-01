export type WorkerHealth = {
  status: "starting" | "ok" | "degraded";
  code: string;
  retryAt: number;
};

export const HEALTHY_WORKER_HEALTH: WorkerHealth = {
  status: "ok",
  code: "",
  retryAt: 0,
};
export const STARTING_WORKER_HEALTH: WorkerHealth = {
  status: "starting",
  code: "",
  retryAt: 0,
};

export function workerHealthFields(
  pool = HEALTHY_WORKER_HEALTH,
  probe = HEALTHY_WORKER_HEALTH,
) {
  return {
    worker_pool_status: pool.status,
    worker_pool_code: pool.code,
    worker_pool_retry_at: pool.retryAt,
    probe_status: probe.status,
    probe_code: probe.code,
    probe_retry_at: probe.retryAt,
  };
}

export type WorkerHealthFields = ReturnType<typeof workerHealthFields>;

export function readDegradedWorkers(
  fields: Partial<WorkerHealthFields> | null | undefined,
) {
  const pool =
    fields?.worker_pool_status === "degraded"
      ? {
          code: fields.worker_pool_code ?? "",
          retryAt: fields.worker_pool_retry_at ?? 0,
        }
      : undefined;
  const probe =
    fields?.probe_status === "degraded"
      ? { code: fields.probe_code ?? "", retryAt: fields.probe_retry_at ?? 0 }
      : undefined;
  return { ...(pool ? { pool } : {}), ...(probe ? { probe } : {}) };
}

export function describeWorkerHealth({
  pool,
  probe,
}: ReturnType<typeof readDegradedWorkers>): string | null {
  const parts = [
    pool && `Worker pool · ${pool.code}`,
    probe && `Probe · ${probe.code}`,
  ].filter(Boolean);
  if (!parts.length) return null;
  const retryAt = Math.min(
    pool?.retryAt || Infinity,
    probe?.retryAt || Infinity,
  );
  if (Number.isFinite(retryAt))
    parts.push(`Retry at ${new Date(retryAt).toLocaleTimeString()}`);
  return parts.join(" · ");
}

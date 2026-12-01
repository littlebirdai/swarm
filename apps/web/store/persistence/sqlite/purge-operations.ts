import { OWNER_READ_TIMEOUT_MS, within } from "./cache-locks";
import { permitsPurge, type PurgeRequest } from "./connection-machine";
import {
  freshEpoch,
  OwnershipError,
  publishEpoch,
  readEpoch,
  readToken,
  type CacheToken,
  type MemoryReason,
  type OwnerRecord,
} from "./epoch-ownership";
import type { createOwnershipOperations } from "./ownership-operations";
import type { CacheEpoch, ResetPreparation } from "./protocol";
import { prepareRotation, type RotationDeps } from "./rotation";
import { WorkerRpcError } from "./rpc-channel";

export async function runPurge(
  deps: RotationDeps,
  operations: ReturnType<typeof createOwnershipOperations>,
  request: PurgeRequest,
  signal: AbortSignal,
  hooks: {
    prepareReset?(
      request: PurgeRequest,
      signal: AbortSignal,
    ): Promise<ResetPreparation>;
    canUseOpfs: boolean;
    onLocked(): void;
    onCommitted(owner: OwnerRecord): void;
  },
) {
  const { auth, epochStore, schemaVersion, locks, directories, now } = deps;
  const preparation =
    request.kind === "reset"
      ? await hooks.prepareReset?.(request, signal)
      : undefined;
  return operations.underLock(signal, async (attempt) => {
    hooks.onLocked();
    let stored: CacheEpoch | null = null;
    let readError: unknown;
    try {
      stored = readEpoch(epochStore);
    } catch (error) {
      readError = error;
    }
    const owner = await operations.commitPurge(request, attempt, stored);
    hooks.onCommitted(owner);
    if (request.skipPublish) throw new OwnershipError(request.skipPublish);
    if (readError) throw readError;
    if (!locks || !directories || !hooks.canUseOpfs)
      throw new OwnershipError("opfs");
    if (
      preparation &&
      stored?.principal === request.principal &&
      stored?.schemaVersion === schemaVersion
    ) {
      try {
        await prepareRotation(deps, operations, stored, owner, attempt, {
          reset: preparation,
        });
        return;
      } catch (error) {
        attempt.throwIfAborted();
        if (
          error instanceof OwnershipError ||
          (error instanceof WorkerRpcError &&
            (error.code === "quota-exceeded" || error.code === "opfs-missing"))
        )
          throw error;
      }
    }
    if (preparation?.capture.length) {
      await prepareRotation(deps, operations, null, owner, attempt, {
        reset: preparation,
        empty: true,
        recovery: { stored },
      });
      return;
    }
    const fresh = await within(
      attempt,
      deps.ownerTimeoutMs ?? OWNER_READ_TIMEOUT_MS,
      new OwnershipError("opfs"),
      () => freshEpoch(directories, stored, schemaVersion, owner, now()),
    );
    publishEpoch(epochStore, stored, fresh, attempt, () =>
      readToken(auth, owner.principal, request.kind !== "reset"),
    );
  });
}

export function purgeExit(
  token: CacheToken,
  waiting: PurgeRequest | undefined,
  error: unknown,
  committed: OwnerRecord | undefined,
) {
  const held =
    token.state === "unreadable" || token.state === "unparsable"
      ? token.state
      : null;
  const hold = Boolean(held && (!waiting || !permitsPurge(waiting, held)));
  if (!hold && !waiting && committed && committed.principal !== token.principal)
    return { result: "reboot" as const, retry: false };
  const retry =
    !committed &&
    error instanceof OwnershipError &&
    error.reason === "tokenHold";
  let reason: MemoryReason | undefined;
  if (!hold && !waiting && token.principal && error) {
    if (error instanceof OwnershipError) {
      if (
        error.reason !== "changed" &&
        error.reason !== "restart" &&
        error.reason !== "tokenHold"
      )
        reason = error.reason;
    } else if (
      error instanceof WorkerRpcError &&
      error.code === "quota-exceeded"
    )
      reason = "opfsQuota";
    else if (error instanceof WorkerRpcError && error.code === "opfs-missing")
      reason = "opfs";
    else reason = "idbUnavailable";
  }
  return {
    result: hold ? ("hold" as const) : ("reboot" as const),
    retry,
    reason,
    attachment: committed && { ...committed, generation: 0, copyLineage: 0 },
    publishRestart:
      error instanceof OwnershipError && error.reason === "restart",
  };
}

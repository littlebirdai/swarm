import type { AuthPrincipalTracker } from "@platform/auth/web";
import { ensureScopeFence, ScopeCommitFailure } from "../../scope-commit";
import { scopeCollections, type HeldScopeRows } from "../../scope-replay-rows";
import type { CacheStorage, ScopeStorage } from "../storage";
import type { JournalBridge } from "./journal-bridge";
import type { EpochRequests } from "./epoch-requests";
import { sameEpoch } from "./protocol";
import { WorkerRpcError, type WorkerConnection } from "./worker-connection";

type ScopeWorkerPorts = {
  auth: Pick<AuthPrincipalTracker, "resolve" | "epoch">;
  connection: Pick<
    WorkerConnection,
    "ensureActiveEpoch" | "activeEpoch" | "holdsLock"
  >;
  requests: EpochRequests;
  journal: Pick<JournalBridge, "loadOutboxStrict">;
  inactive(): boolean;
  stillCurrent(epoch: number, principal: string | null): boolean;
  inMemory(): boolean;
  flush(): Promise<void>;
  rotations: Set<() => void>;
  reserve(run: Promise<unknown>): () => void;
};

export function workerScopeStorage(opts: ScopeWorkerPorts): {
  scopeStorage: ScopeStorage;
  loadOutboxStrict: NonNullable<CacheStorage["loadOutboxStrict"]>;
} {
  const {
    auth,
    connection,
    requests,
    journal,
    inactive,
    stillCurrent,
    rotations,
  } = opts;
  async function scopedEpoch(fence: () => boolean) {
    ensureScopeFence(fence);
    const epoch = await connection.ensureActiveEpoch();
    ensureScopeFence(fence);
    if (!epoch?.principal || opts.inMemory())
      throw new ScopeCommitFailure("storage");
    return { epoch, principal: epoch.principal };
  }
  async function scopeRecords(fence: () => boolean) {
    const { epoch, principal } = await scopedEpoch(fence);
    const records = await requests.send(
      epoch,
      principal,
      "loadScopeRecords",
      {},
    );
    ensureScopeFence(fence);
    if (!records) throw new ScopeCommitFailure("storage");
    return records;
  }
  async function strictOutbox() {
    if (inactive() || !journal.loadOutboxStrict)
      throw new ScopeCommitFailure("storage");
    const principal = await auth.resolve();
    const authEpoch = auth.epoch();
    const rows = await journal.loadOutboxStrict();
    ensureScopeFence(() => stillCurrent(authEpoch, principal));
    return rows;
  }
  return {
    loadOutboxStrict: strictOutbox,
    scopeStorage: {
      onRotation(callback) {
        rotations.add(callback);
        return () => {
          rotations.delete(callback);
        };
      },
      loadRecords: scopeRecords,
      async loadReplica(fence) {
        const { epoch, principal } = await scopedEpoch(fence);
        const [records, result] = await Promise.all([
          requests.send(epoch, principal, "loadScopeRecords", {}),
          requests.send(epoch, principal, "loadCache", {
            keys: scopeCollections,
          }),
        ]);
        ensureScopeFence(fence);
        if (!records) throw new ScopeCommitFailure("storage");
        const rows = Object.fromEntries(
          scopeCollections.map((key) => [key, result?.[key] ?? {}]),
        ) as HeldScopeRows;
        return { records, rows };
      },
      async commit(input, fence, rowKeys, memoryProtected) {
        const durable = await strictOutbox();
        const { epoch, principal } = await scopedEpoch(fence);
        if (!connection.holdsLock()) throw new ScopeCommitFailure("fence");
        const current = () =>
          fence() &&
          connection.holdsLock() &&
          sameEpoch(connection.activeEpoch(), epoch);
        await opts.flush();
        ensureScopeFence(current);
        const protectedRows = new Set(memoryProtected());
        for (const entry of durable)
          for (const key of rowKeys(entry)) protectedRows.add(key);
        const run = requests.send(epoch, principal, "writeScopeCommit", {
          commit: input,
          protectedRows: [...protectedRows],
        });
        const release = opts.reserve(run);
        try {
          const result = await run;
          ensureScopeFence(current);
          return result;
        } catch (error) {
          if (
            error instanceof WorkerRpcError &&
            error.code === "scope-delta-refused"
          )
            throw new ScopeCommitFailure("delta_refused");
          throw error;
        } finally {
          release();
        }
      },
    },
  };
}

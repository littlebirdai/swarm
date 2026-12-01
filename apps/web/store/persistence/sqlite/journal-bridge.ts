import { takeBootReadPhase } from "../hydration";
import { timeBootRead } from "../storage-timings";
import { broadcastOutboxPut, broadcastOutboxRetire } from "../shared-outbox";
import type { CacheOwnerJournal, OwnerRecord } from "./epoch-ownership";
import { createOwnerJournal } from "./owner-journal";
import { createJournalRetry } from "./journal-retry";
import { pendingRowKey } from "./protected-rows";
import { storableActionArgs } from "../../../lib/tab-safe-path";
import { COMPOSER_RETRY_PREFIX } from "../schema";
import type { Patch } from "mutative";
import { sameShape, type PendingEntry } from "@platform/engine";
import { authPrincipal } from "../../../lib/authPrincipal";
import { DOCS_SHOTS } from "../../../lib/docsShots/flag";
import { expireExcludeTombstones } from "../../cacheRetention";
import { queuedMessagesFromPending } from "../../pendingMessageJournal";
import { db } from "../db";
import { decodeOutboxRow, encodeOutboxRow } from "../outbox-row";

import {
  readWebPendingInput,
  sweepWebPendingInput,
  writeWebPendingInput,
} from "./web-pending-input";
import type { CacheStorage } from "../storage";

class OutboxReadError extends Error {
  constructor(cause?: unknown) {
    super("Cannot read the active account outbox", { cause });
    this.name = "OutboxReadError";
  }
}

export type JournalBridge = Pick<
  CacheStorage,
  | "enqueueDispatch"
  | "removeDispatch"
  | "loadOutbox"
  | "loadOutboxStrict"
  | "outboxAccountId"
  | "persistPendingMessageChanges"
> & {
  owner: CacheOwnerJournal;
  retryWrites?(): Promise<void>;
  setRetryEligible?(eligible: boolean): void;
  retryProtectedKeys?(principal: string): readonly string[];
  sweepPendingInput?(reusedOwner?: boolean): void;
  loadJournalKeys(
    keys: readonly string[] | undefined,
    context: Record<string, unknown>,
    principal: string | null,
  ): Promise<Record<string, any>>;
  writePendingEntries(
    patches: readonly Patch[],
    pending?: Readonly<Record<string, PendingEntry>>,
  ): Promise<void>;
};

function outboxProtectedKeys(
  entry: Parameters<JournalBridge["enqueueDispatch"]>[0],
): string[] {
  return [
    ...(entry.pendingKeys ?? []),
    ...(entry.locks ?? [])
      .filter((lock) => lock.membership !== "exclude")
      .map((lock) => `${lock.storeKey}:${lock.recordId}`),
    ...(Array.isArray(entry.patches) ? entry.patches : [])
      .filter((patch) => patch?.op !== "remove" && patch?.path?.length > 1)
      .map((patch) => `${patch.path[0]}:${patch.path[1]}`),
  ];
}

export function createIdbJournalBridge(
  onHealth: (error: unknown | null) => void = () => {},
): JournalBridge & {
  readProtectedKeys(principal: string): Promise<ReadonlySet<string>>;
  pruneIncludeLocks(
    candidates: Readonly<Record<string, PendingEntry>>,
    stillOrphaned: (key: string) => boolean,
  ): Promise<string[]>;
  saveComposerRetry(
    accountId: string,
    key: string,
    value: unknown,
  ): Promise<boolean>;
} {
  const retry = createJournalRetry(authPrincipal, onHealth, () =>
    onHealth(null),
  );
  let pendingSweep = false;
  const checkAuth = (principal: string, authEpoch: number) => {
    if (
      authPrincipal.current() !== principal ||
      authPrincipal.epoch() !== authEpoch
    )
      throw new Error("Journal owner changed");
  };
  const checkOwner = async (principal: string, authEpoch: number) => {
    const owner = await db.meta.get("cacheOwner");
    if (owner?.value?.principal !== principal)
      throw new Error("Journal owner changed");
    checkAuth(principal, authEpoch);
  };
  async function loadCurrentOutbox() {
    try {
      const principal = await authPrincipal.resolve();
      if (!principal) throw new OutboxReadError();
      const authEpoch = authPrincipal.epoch();
      return await db.transaction("r", db.meta, db.dispatchOutbox, async () => {
        const rows = await timeBootRead(
          takeBootReadPhase("outbox"),
          "dispatchOutbox",
          () => db.dispatchOutbox.toArray(),
        );
        await checkOwner(principal, authEpoch);
        return rows
          .filter((row) => row.accountId === principal)
          .map(decodeOutboxRow);
      });
    } catch (error) {
      if (error instanceof OutboxReadError) throw error;
      throw new OutboxReadError(error);
    }
  }

  return {
    retryWrites: retry.retry,
    setRetryEligible: retry.setEligible,
    retryProtectedKeys: retry.protectedKeys,
    async pruneIncludeLocks(candidates, stillOrphaned) {
      const principal = authPrincipal.current();
      if (!principal) return [];
      const authEpoch = authPrincipal.epoch();
      const keys = Object.keys(candidates);
      return db.transaction(
        "rw",
        db.meta,
        db.dispatchOutbox,
        db.pendingEntries,
        async () => {
          await checkOwner(principal, authEpoch);
          const [outbox, entries] = await Promise.all([
            db.dispatchOutbox.toArray(),
            db.pendingEntries.bulkGet(keys),
          ]);
          checkAuth(principal, authEpoch);
          const live = new Set([
            ...outbox
              .filter((row) => row.accountId === principal)
              .flatMap((row) => decodeOutboxRow(row).pendingKeys ?? []),
            ...retry.outboxPendingKeys(principal),
          ]);
          const removed = keys.filter((key, i) => {
            const entry = entries[i];
            return (
              !live.has(key) &&
              stillOrphaned(key) &&
              (!entry ||
                (entry.accountId === principal &&
                  sameShape(entry.value, candidates[key])))
            );
          });
          if (removed.length) await db.pendingEntries.bulkDelete(removed);
          return removed;
        },
      );
    },
    async readProtectedKeys(principal) {
      const authEpoch = authPrincipal.epoch();
      const durable = await db
        .transaction(
          "r",
          db.meta,
          db.dispatchOutbox,
          db.pendingEntries,
          async () => {
            await checkOwner(principal, authEpoch);
            const [outbox, pending] = await Promise.all([
              db.dispatchOutbox.toArray(),
              db.pendingEntries.toArray(),
            ]);
            checkAuth(principal, authEpoch);
            const locks = expireExcludeTombstones(
              Object.fromEntries(
                pending
                  .filter((row) => row.accountId === principal)
                  .map(({ key, value }) => [key, value]),
              ),
              Date.now(),
            );
            return [
              ...outbox
                .filter((row) => row.accountId === principal)
                .map(decodeOutboxRow)
                .flatMap(outboxProtectedKeys),
              ...Object.entries(locks).map(([key, value]) =>
                pendingRowKey(key, value.type),
              ),
            ];
          },
        )
        .catch((): string[] => []);
      if (
        authPrincipal.current() !== principal ||
        authPrincipal.epoch() !== authEpoch
      )
        return new Set();
      return new Set([...durable, ...retry.protectedKeys(principal)]);
    },
    saveComposerRetry(accountId, key, value) {
      const authEpoch = authPrincipal.epoch();
      return retry.enqueue({
        accountId,
        authEpoch,
        write: () =>
          db.transaction("rw", db.meta, async () => {
            await checkOwner(accountId, authEpoch);
            if (value === undefined) await db.meta.delete(key);
            else await db.meta.put({ key, value });
          }),
      });
    },
    owner: createOwnerJournal({
      async open() {
        await db.open();
        return db.backendDB();
      },
      ownerStore: "meta",
      readOwnerKey: "cacheOwner",
      decodeOwner(value) {
        const row = (value as { value?: Partial<OwnerRecord> } | undefined)
          ?.value;
        if (
          !row ||
          typeof row.accountEpoch !== "number" ||
          (typeof row.principal !== "string" && row.principal !== null)
        )
          return null;
        return { principal: row.principal, accountEpoch: row.accountEpoch };
      },
      encodeOwner: (value) => ({ key: "cacheOwner", value }),
      journalStores: {
        dispatchOutbox(value, key) {
          return {
            key,
            accountId: (value as { accountId?: string }).accountId ?? null,
          };
        },
        pendingEntries(value, key) {
          return {
            key,
            accountId: (value as { accountId?: string }).accountId ?? null,
          };
        },
        meta(_value, key) {
          const name = String(key);
          return name.startsWith(COMPOSER_RETRY_PREFIX)
            ? {
                key,
                accountId:
                  name.slice(COMPOSER_RETRY_PREFIX.length).split(":")[0] ??
                  null,
              }
            : null;
        },
      },
    }),
    enqueueDispatch(entry) {
      const accountId = authPrincipal.current() ?? authPrincipal.snapshot();
      if (
        DOCS_SHOTS ||
        !accountId ||
        (entry.accountId !== undefined && entry.accountId !== accountId)
      )
        return;
      const authEpoch = authPrincipal.epoch();
      const row = encodeOutboxRow({
        ...entry,
        accountId,
        args: storableActionArgs(entry.action, entry.args),
      });
      return retry
        .enqueue({
          accountId,
          authEpoch,
          key: entry.id,
          protectedKeys: outboxProtectedKeys(entry),
          outboxPendingKeys: entry.pendingKeys,
          write: async () => {
            await db.transaction("rw", db.meta, db.dispatchOutbox, async () => {
              await checkOwner(accountId, authEpoch);
              await db.dispatchOutbox.put(row);
              checkAuth(accountId, authEpoch);
            });
            broadcastOutboxPut(accountId, decodeOutboxRow(row));
          },
        })
        .then((persisted) => ({ persisted }));
    },
    async removeDispatch(id, accountId = authPrincipal.current() ?? undefined) {
      if (DOCS_SHOTS || !accountId) return;
      retry.cancel(accountId, id);
      const authEpoch = authPrincipal.epoch();
      await retry.enqueue({
        accountId,
        authEpoch,
        write: async () => {
          await db.transaction("rw", db.meta, db.dispatchOutbox, async () => {
            await checkOwner(accountId, authEpoch);
            const row = await db.dispatchOutbox.get(id);
            checkAuth(accountId, authEpoch);
            if (row?.accountId === accountId)
              await db.dispatchOutbox.delete(id);
            checkAuth(accountId, authEpoch);
          });
          broadcastOutboxRetire(accountId, id);
        },
      });
    },
    async loadOutbox() {
      try {
        return await loadCurrentOutbox();
      } catch {
        return [];
      }
    },
    loadOutboxStrict: loadCurrentOutbox,
    outboxAccountId: () => authPrincipal.current() ?? authPrincipal.snapshot(),
    persistPendingMessageChanges(before, after, ownerId) {
      if (!DOCS_SHOTS) return writeWebPendingInput(before, after, ownerId);
    },
    sweepPendingInput(reusedOwner = false) {
      if (reusedOwner && !pendingSweep) return;
      pendingSweep = !sweepWebPendingInput(() => ({
        state: authPrincipal.tokenState(),
        principal: authPrincipal.current(),
      }));
    },
    async loadJournalKeys(keys, context, principal) {
      if (DOCS_SHOTS) return {};
      const claimed = (context.currentUser as { _id?: string } | undefined)
        ?._id;
      const wanted = keys ? new Set(keys) : null;
      if (
        principal !== null &&
        claimed !== undefined &&
        claimed !== principal
      ) {
        const refused: Record<string, any> = {};
        if (wanted?.has("pendingMessages")) refused.pendingMessages = {};
        if (wanted?.has("queuedMessages")) refused.queuedMessages = {};
        return refused;
      }
      if (
        wanted &&
        !["pending", "pendingMessages", "queuedMessages"].some((key) =>
          wanted.has(key),
        )
      )
        return {};
      if (!principal || (await authPrincipal.resolve()) !== principal)
        return {};
      const authEpoch = authPrincipal.epoch();
      const out: Record<string, any> = {};

      if (!wanted || wanted.has("pending")) {
        try {
          const rows = await db.transaction(
            "r",
            db.meta,
            db.pendingEntries,
            async () => {
              const owner = await db.meta.get("cacheOwner");
              if (owner?.value?.principal !== principal) return [];
              return (await db.pendingEntries.toArray()).filter(
                (row) => row.accountId === principal,
              );
            },
          );
          if (rows.length > 0) {
            const raw = Object.fromEntries(
              rows.map(({ key, value }) => [key, value]),
            );
            const pending = expireExcludeTombstones(raw, Date.now());
            if (Object.keys(pending).length > 0) out.pending = pending;
          }
        } catch {}
      }

      if (
        !wanted ||
        wanted.has("pendingMessages") ||
        wanted.has("queuedMessages")
      ) {
        try {
          const pendingMessages = readWebPendingInput(principal);
          if (Object.keys(pendingMessages).length > 0) {
            out.pendingMessages = pendingMessages;
            out.queuedMessages = queuedMessagesFromPending(pendingMessages);
          }
        } catch {}
      }
      return authPrincipal.current() === principal &&
        authPrincipal.epoch() === authEpoch
        ? out
        : {};
    },
    async writePendingEntries(patches, pending) {
      if (DOCS_SHOTS) return;
      const principal = authPrincipal.current();
      if (!principal) return;
      const paths = patches.filter(({ path }) => path[0] === "pending");
      if (!paths.length) return;
      const authEpoch = authPrincipal.epoch();
      if (paths.some(({ path }) => path.length === 1)) {
        const puts = Object.entries(pending ?? {}).map(([key, value]) => ({
          key,
          accountId: principal,
          value,
        }));
        await retry.enqueue({
          accountId: principal,
          authEpoch,
          replacesPending: true,
          protectedKeys: puts.map(({ key, value }) =>
            pendingRowKey(key, value.type),
          ),
          write: () =>
            db.transaction("rw", db.meta, db.pendingEntries, async () => {
              await checkOwner(principal, authEpoch);
              const previous = (await db.pendingEntries.toArray()).filter(
                (row) => row.accountId === principal,
              );
              checkAuth(principal, authEpoch);
              const values = new Map(
                previous.map(({ key, value }) => [key, value]),
              );
              const changed = puts.filter(
                ({ key, value }) => !sameShape(values.get(key), value),
              );
              const deletes = previous
                .filter(({ key }) => !Object.hasOwn(pending ?? {}, key))
                .map(({ key }) => key);
              if (deletes.length) await db.pendingEntries.bulkDelete(deletes);
              if (changed.length) await db.pendingEntries.bulkPut(changed);
            }),
        });
        return;
      }
      const keys = new Set(paths.map(({ path }) => String(path[1])));
      await Promise.all(
        [...keys].map((key) => {
          const value = pending?.[key];
          return retry.enqueue({
            accountId: principal,
            authEpoch,
            pendingKey: key,
            protectedKeys: value ? [pendingRowKey(key, value.type)] : [],
            write: () =>
              db.transaction("rw", db.meta, db.pendingEntries, async () => {
                await checkOwner(principal, authEpoch);
                if (value !== undefined) {
                  await db.pendingEntries.put({
                    key,
                    accountId: principal,
                    value,
                  });
                  return;
                }
                const previous = await db.pendingEntries.get(key);
                checkAuth(principal, authEpoch);
                if (previous?.accountId === principal)
                  await db.pendingEntries.delete(key);
              }),
          });
        }),
      );
    },
  };
}

import type { CacheOwnerJournal, OwnerRecord } from "./epoch-ownership";
import { createOwnerJournal } from "./owner-journal";
import { OWNER_READ_TIMEOUT_MS, within } from "./cache-locks";
import { COMPOSER_RETRY_PREFIX } from "../schema";
import type { Patch } from "mutative";
import { authPrincipal } from "../../../lib/authPrincipal";
import { DOCS_SHOTS } from "../../../lib/docsShots/flag";
import { expireExcludeTombstones } from "../../cacheRetention";
import { queuedMessagesFromPending } from "../../pendingMessageJournal";
import { db } from "../db";
import {
  enqueueDispatch,
  loadOutbox,
  outboxAccountId,
  removeDispatch,
} from "../outbox";
import { writePendingEntries } from "../pending-entries";
import {
  loadPendingInput,
  persistPendingMessageChanges,
} from "../pendingInputJournal";
import { purgeLocalCache } from "../purge";
import type { CacheStorage } from "../storage";

export type JournalBridge = Pick<
  CacheStorage,
  | "enqueueDispatch"
  | "removeDispatch"
  | "loadOutbox"
  | "outboxAccountId"
  | "persistPendingMessageChanges"
> & {
  owner: CacheOwnerJournal;
  loadJournalKeys(
    keys: readonly string[] | undefined,
    context: Record<string, unknown>,
    principal: string | null,
  ): Promise<Record<string, any>>;
  writePendingEntries(patches: readonly Patch[], pending: any): Promise<void>;
  purgeJournal(keepPendingInputFor: string | null): Promise<void>;
};

async function ownerStampMatches(principal: string): Promise<boolean> {
  try {
    const row = await within(
      new AbortController().signal,
      OWNER_READ_TIMEOUT_MS,
      new Error("The cache owner could not be read"),
      async () => db.meta.get("cacheOwner"),
    );
    return row?.value?.principal === principal;
  } catch {
    return false;
  }
}

export function createIdbJournalBridge(): JournalBridge {
  return {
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
        pendingEntries(value, key, previousOwner) {
          return {
            key,
            accountId:
              (value as { accountId?: string }).accountId ??
              previousOwner?.principal ??
              null,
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
    enqueueDispatch,
    removeDispatch,
    loadOutbox,
    outboxAccountId,
    persistPendingMessageChanges,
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
      if (
        !principal ||
        (await authPrincipal.resolve()) !== principal ||
        !(await ownerStampMatches(principal))
      )
        return {};
      const out: Record<string, any> = {};

      if (!wanted || wanted.has("pending")) {
        try {
          const rows = await db.pendingEntries.toArray();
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
          const pendingMessages = await loadPendingInput(principal);
          if (Object.keys(pendingMessages).length > 0) {
            out.pendingMessages = pendingMessages;
            out.queuedMessages = queuedMessagesFromPending(pendingMessages);
          }
        } catch {}
      }
      return out;
    },
    async writePendingEntries(patches, pending) {
      if (DOCS_SHOTS) return;
      const principal = authPrincipal.current();
      if (!principal) return;
      if (
        !(await ownerStampMatches(principal)) ||
        authPrincipal.current() !== principal
      )
        return;
      await writePendingEntries(patches, pending ?? {});
    },
    async purgeJournal(keepPendingInputFor) {
      if (DOCS_SHOTS) return;
      await purgeLocalCache({
        keepPendingInputFor,
        reason: "sqlite-journal-purge",
      });
    },
  };
}

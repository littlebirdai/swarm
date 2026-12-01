import { broadcastOutboxPut, broadcastOutboxRetire } from "./shared-outbox";
import { DOCS_SHOTS } from "../../lib/docsShots/flag";
import { storableActionArgs } from "../../lib/tab-safe-path";
import { deleteDatabaseWithTimeout, readV2LegacyOutbox } from "../idbV2Salvage";
import { retryOutboxPut } from "../outboxPutRetry";
import { db } from "./db";
import { takeBootReadPhase } from "./hydration";
import { persistenceOwned } from "./ownership";
import { timeBootRead } from "./storage-timings";
import { decodeOutboxRow, encodeOutboxRow } from "./outbox-row";

import type { OutboxEntry } from "@platform/engine";
import { authPrincipal } from "../../lib/authPrincipal";

export type { OutboxEntry };
export const outboxAccountId = authPrincipal.snapshot;

// Return the real promises: the middleware's storage watchdog and outbox
// retirement need to observe commit/failure. Swallowing errors here would
// report a wedged IndexedDB as healthy.
export function enqueueDispatch(entry: OutboxEntry): Promise<void> {
  // A write for an account this window no longer acts for parks nowhere: the
  // clear that follows the boundary unbinds the outbox, and this covers the
  // gap before that clear. Resolved, not rejected: it is not a storage fault.
  // Docs shots keep nothing, their outbox included.
  if (DOCS_SHOTS) return Promise.resolve();
  // The engine hands over the args as the caller passed them; a tab address in them is stored in its safe form (lib/tabSafePath).
  const accountId = outboxAccountId();
  if (
    !accountId ||
    (entry.accountId === undefined
      ? !persistenceOwned()
      : entry.accountId !== accountId)
  )
    return Promise.resolve();
  const row = encodeOutboxRow({
    ...entry,
    accountId,
    args: storableActionArgs(entry.action, entry.args),
  });
  return retryOutboxPut(() => db.dispatchOutbox.put(row)).then(() => {
    broadcastOutboxPut(accountId, decodeOutboxRow(row));
  });
}

export async function removeDispatch(id: string): Promise<void> {
  const principal = outboxAccountId();
  await db.dispatchOutbox.delete(id);
  if (principal) broadcastOutboxRetire(principal, id);
}

export class OutboxReadError extends Error {
  constructor(cause?: unknown) {
    super("Cannot read the active account outbox", { cause });
    this.name = "OutboxReadError";
  }
}

export async function loadOutboxStrict(): Promise<OutboxEntry[]> {
  try {
    const accountId = outboxAccountId();
    if (!accountId) throw new OutboxReadError();
    const rows = await db.transaction(
      "rw",
      db.dispatchOutbox,
      db.meta,
      async () => {
        const entries = await timeBootRead(
          takeBootReadPhase("outbox"),
          "dispatchOutbox",
          () => db.dispatchOutbox.toArray(),
        );
        if (accountId !== outboxAccountId()) throw new OutboxReadError();
        const legacy = entries.filter((row) => row.accountId === undefined);
        if (legacy.length) {
          const [stamp, user] = await db.meta.bulkGet([
            "cacheOwner",
            "currentUser",
          ]);
          if (
            (stamp?.value?.principal === accountId ||
              (!stamp && user?.value?._id === accountId)) &&
            (!user || user.value?._id === accountId) &&
            accountId === outboxAccountId()
          ) {
            for (const row of legacy) row.accountId = accountId;
            await db.dispatchOutbox.bulkPut(legacy);
          }
        }
        return entries.filter((row) => row.accountId === accountId);
      },
    );
    if (accountId !== outboxAccountId()) throw new OutboxReadError();
    return rows.sort((a, b) => a.ts - b.ts).map(decodeOutboxRow);
  } catch (error) {
    if (error instanceof OutboxReadError) throw error;
    throw new OutboxReadError(error);
  }
}

export async function loadOutbox(): Promise<OutboxEntry[]> {
  try {
    return await loadOutboxStrict();
  } catch {
    return [];
  }
}

// -- One-time salvage of the retired local-first v2 databases --
// Earlier builds parked durable writes in per-principal databases
// ("codecast-store-v2:<origin>:<principal>", legacyOutbox store). Move any
// parked rows into the dispatch outbox so nothing a user typed is lost, then
// delete those databases (and the "codecast-launcher-v2:*" launcher metadata).
// Row shape is compatible: both sides persisted the middleware's OutboxEntry.
export async function salvageLocalFirstV2Data(): Promise<number> {
  if (
    typeof indexedDB === "undefined" ||
    typeof indexedDB.databases !== "function"
  )
    return 0;
  const accountId = outboxAccountId();
  if (!accountId) return 0;
  const ownedDatabase = `codecast-store-v2:${globalThis.location?.origin}:${accountId}`;
  let salvaged = 0;
  let names: string[] = [];
  try {
    names = (await indexedDB.databases())
      .map((d) => d.name)
      .filter(
        (n): n is string =>
          !!n &&
          (n.startsWith("codecast-store-v2:") ||
            n.startsWith("codecast-launcher-v2:")),
      );
  } catch {
    return 0;
  }
  for (const name of names) {
    try {
      if (name.startsWith("codecast-store-v2:")) {
        if (name !== ownedDatabase) continue;
        const rows = await readV2LegacyOutbox(name);
        for (const row of rows) {
          if (
            !row ||
            typeof row !== "object" ||
            typeof (row as any).id !== "string"
          )
            continue;
          if (accountId !== outboxAccountId()) return salvaged;
          const entry = row as OutboxEntry;
          if (entry.accountId && entry.accountId !== accountId) continue;
          await db.dispatchOutbox.put(encodeOutboxRow({ ...entry, accountId }));
          salvaged++;
        }
      }
      await deleteDatabaseWithTimeout(name);
    } catch (error) {
      console.error(`[idbCache] v2 salvage failed for ${name}`, error);
    }
  }
  if (salvaged > 0)
    console.warn(
      `[idbCache] salvaged ${salvaged} parked writes from retired v2 storage`,
    );
  return salvaged;
}

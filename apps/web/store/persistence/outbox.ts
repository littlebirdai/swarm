import { broadcastOutboxPut, broadcastOutboxRetire } from "./shared-outbox";
import { DOCS_SHOTS } from "../../lib/docsShots/flag";
import { storableActionArgs } from "../../lib/tab-safe-path";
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
  if (
    DOCS_SHOTS ||
    entry.action === "beginSavedReadingAnchor" ||
    entry.action === "saveSavedReadingAnchor"
  )
    return Promise.resolve();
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
    const rows = await db.transaction("r", db.dispatchOutbox, async () => {
      const entries = await timeBootRead(
        takeBootReadPhase("outbox"),
        "dispatchOutbox",
        () => db.dispatchOutbox.toArray(),
      );
      return entries.filter((row) => row.accountId === accountId);
    });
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

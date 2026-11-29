import { open, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  DeliveryReceiptJournal,
  DeliveryReceiptRecord,
} from "@codecast/provider-contract";

export function journalAt(directory: string): DeliveryReceiptJournal {
  const path = join(directory, "delivery-receipts.jsonl");
  async function load(): Promise<
    { session: string; checkpoint: string; record: DeliveryReceiptRecord }[]
  > {
    const source = await readFile(path, "utf8").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "";
        throw error;
      },
    );
    return source
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }
  return {
    async read(session, checkpoint) {
      return (await load()).flatMap((saved) =>
        saved.session === session && saved.checkpoint === checkpoint
          ? [saved.record]
          : [],
      );
    },
    async find(session, checkpoint, deliveryId, signal) {
      return (await this.read(session, checkpoint, signal)).find(
        (receipt) => receipt.delivery_id === deliveryId,
      );
    },
    async forget(session, checkpoint, deliveryId) {
      const remaining = (await load()).filter(
        (saved) =>
          saved.session !== session ||
          saved.checkpoint !== checkpoint ||
          saved.record.delivery_id !== deliveryId,
      );
      await writeFile(
        path,
        remaining.map((entry) => JSON.stringify(entry) + "\n").join(""),
      );
    },
    async record(session, checkpoint, record) {
      const file = await open(path, "a");
      try {
        await file.writeFile(
          JSON.stringify({ session, checkpoint, record }) + "\n",
        );
        await file.sync();
      } finally {
        await file.close();
      }
    },
  };
}

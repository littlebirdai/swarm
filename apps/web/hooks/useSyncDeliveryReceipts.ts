import { api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore } from "../store/inboxStore";
import {
  deliveryReceiptRequests,
  settleDeliveryReceipts,
} from "../lib/syncDeliveryReceipts";
import { useQueryNoThrow } from "./useQueryNoThrow";
import { useWatchEffect } from "./useWatchEffect";

export function useSyncDeliveryReceipts() {
  const idsJson = useInboxStore((s) =>
    JSON.stringify(deliveryReceiptRequests(s.pending)),
  );
  const cursorSig = useInboxStore((s) =>
    Object.entries(s.scopeRecords.cursors)
      .map(([key, value]) => `${key}:${value.position}`)
      .sort()
      .join("|"),
  );
  const ids = JSON.parse(idsJson);
  const { data } = useQueryNoThrow(
    (api as any).syncOutbox.getReceipts,
    ids.length ? { receipts: ids } : "skip",
  );
  useWatchEffect(() => {
    if (Array.isArray(data))
      settleDeliveryReceipts(useInboxStore.getState(), data);
  }, [data, cursorSig, idsJson]);
}

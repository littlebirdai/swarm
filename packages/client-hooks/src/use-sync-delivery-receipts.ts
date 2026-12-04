import { api } from "@swarm/convex/convex/_generated/api";
import { useInboxStore } from "@swarm/client-store/inbox-store";
import {
  deliveryReceiptRequests,
  settleDeliveryReceipts,
} from "@swarm/client-models/sync-delivery-receipts";
import { useQueryNoThrow } from "./use-query-no-throw";
import { useWatchEffect } from "./use-watch-effect";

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

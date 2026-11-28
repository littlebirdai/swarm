import type { PermitsNextRequest } from "@codecast/edge-contract";
import { setBoundedMap } from "./journals";

export type ReceiptWaits = ReturnType<typeof makeReceiptWaits>;

export function makeReceiptWaits() {
  const awaiting = new Map<
    string,
    { run: PermitsNextRequest; deliveryId: string }
  >();
  const refused = new Map<string, PermitsNextRequest>();
  return {
    expect: (run: PermitsNextRequest, deliveryId: string) => {
      refused.delete(run.session);
      setBoundedMap(awaiting, run.session, { run, deliveryId });
    },
    awaiting: (session: string) => awaiting.get(session)?.run,
    awaitedDelivery: (session: string) => awaiting.get(session)?.deliveryId,
    refuse: (run: PermitsNextRequest) => {
      setBoundedMap(refused, run.session, run);
    },
    refused: () => [...refused.values()],
    clear: (session: string) => {
      awaiting.delete(session);
      refused.delete(session);
    },
  };
}

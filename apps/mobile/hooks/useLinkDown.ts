import {
  connectionChipCopy,
  useAppOffline,
  type ConnectionChipCopy,
} from "@swarm/client-hooks/use-app-offline";

export function useLinkDown(): ConnectionChipCopy | null {
  return connectionChipCopy(useAppOffline());
}

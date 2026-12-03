import {
  connectionChipCopy,
  useAppOffline,
  type ConnectionChipCopy,
} from "@codecast/client-hooks/use-app-offline";

export function useLinkDown(): ConnectionChipCopy | null {
  return connectionChipCopy(useAppOffline());
}

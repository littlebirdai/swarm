import { HardDrive } from "lucide-react";
import { useInboxStore } from "../store/inboxStore";
import { useStatusNotice } from "../hooks/useStatusNotice";

const titles = {
  stalled: "Local storage is not keeping up",
  blocked: "Another Codecast window is blocking a storage update",
  journalQuota:
    "Device storage is full. Unsent changes are kept until you close this tab.",
  idbUnavailable:
    "Local storage is unavailable. Changes are not saved on this device.",
  idbBlocked:
    "Local storage is unavailable. Changes are not saved on this device.",
  ownerBusy:
    "Local storage is unavailable. Changes are not saved on this device.",
  epochStore:
    "Local storage is unavailable. Changes are not saved on this device.",
  opfsQuota: "Device storage is full. The local cache is off.",
  rotationLimit: "The local cache stopped working.",
  schemaNewer: "Codecast was updated in another tab. Reload to continue.",
};

export function StorageHealthBanner() {
  const error = useInboxStore((s) => s.journalError ?? s.cacheError);
  useStatusNotice(
    "storage-health",
    error ? { tone: "orange", icon: HardDrive, title: titles[error] } : null,
  );
  return null;
}

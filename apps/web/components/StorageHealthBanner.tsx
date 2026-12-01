import { HardDrive } from "lucide-react";
import { useInboxStore } from "../store/inboxStore";
import { useStatusNotice } from "../hooks/useStatusNotice";

const journalTitles = {
  stalled: "Local storage is not keeping up",
  blocked: "Another Codecast window is blocking a storage update",
  journalQuota:
    "Device storage is full. Unsent changes are kept until you close this tab.",
  idbUnavailable:
    "A save failed. Unsent changes are kept until you close this tab.",
};

const cacheTitles = {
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
  schemaNewer: "Codecast was updated in another tab.",
};

export function StorageHealthBanner() {
  const journalError = useInboxStore((s) => s.journalError);
  const cacheError = useInboxStore((s) => s.cacheError);
  const title = journalError
    ? journalTitles[journalError]
    : cacheError && cacheTitles[cacheError];
  useStatusNotice(
    "storage-health",
    title
      ? {
          tone: "orange",
          icon: HardDrive,
          title,
          action: !journalError && cacheError && (
            <button
              onClick={() => window.location.reload()}
              className="rounded bg-sol-orange/20 px-2 py-0.5 text-xs font-medium text-sol-orange"
            >
              Reload
            </button>
          ),
        }
      : null,
  );
  return null;
}

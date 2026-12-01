import Link from "next/link";
import {
  OWNED_RECOVERY_WARNING,
  useOwnedRecoveryWarning,
} from "../../hooks/use-owned-recovery-warning";

export function OwnedRecoveryWarning({
  conversationId,
}: {
  conversationId: string;
}) {
  const device = useOwnedRecoveryWarning(conversationId);
  if (!device) return null;
  return (
    <Link
      href={`/resources?machine=${encodeURIComponent(device)}`}
      className="block border-b border-sol-orange/25 px-4 py-2 text-xs text-sol-orange hover:underline"
    >
      {OWNED_RECOVERY_WARNING}
    </Link>
  );
}

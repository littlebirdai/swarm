"use client";

import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { useInboxStore } from "../../../store/inboxStore";
import { SsoSettingsPanel } from "../../../components/settings/SsoSettingsPanel";

export default function SsoPage() {
  const activeTeamId = useInboxStore(
    (s) => s.clientState.ui?.active_team_id,
  ) as Id<"teams"> | undefined;
  if (!activeTeamId) {
    return (
      <p className="mx-auto max-w-3xl px-1 text-sm text-sol-text-muted">
        Switch to a team to set up SSO.
      </p>
    );
  }
  return <SsoSettingsPanel teamId={activeTeamId} />;
}

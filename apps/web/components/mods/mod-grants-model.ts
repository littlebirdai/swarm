import type { ExtGrantPhase } from "@codecast/mods/ext-grants";
import { serverCapabilitiesOf } from "@codecast/mods/mods";
import type { ModRow } from "../../lib/mods/host";
import type { SwitchLedger } from "../consequential/ConsequentialSwitch";

export type GrantAction =
  | "request"
  | "approve"
  | "suspend"
  | "resume"
  | "revoke"
  | "uninstall";

export const GRANT_ACTIONS: Record<ExtGrantPhase, readonly GrantAction[]> = {
  uninstalled: ["request"],
  requested: ["approve", "uninstall"],
  granted: ["suspend", "revoke"],
  suspended: ["resume", "revoke"],
  revoked: ["request", "uninstall"],
};

export const ACTION_LABEL: Record<GrantAction, string> = {
  request: "Request",
  approve: "Approve",
  suspend: "Suspend",
  resume: "Resume",
  revoke: "Revoke",
  uninstall: "Uninstall",
};

export const PHASE_TONE: Record<ExtGrantPhase, string> = {
  uninstalled: "var(--sol-text-dim)",
  requested: "var(--sol-yellow)",
  granted: "var(--sol-green)",
  suspended: "var(--sol-orange)",
  revoked: "var(--sol-red)",
};

export type GrantRow = {
  extensionId: string;
  title: string;
  phase: ExtGrantPhase;
  requested: string[];
  approved: string[];
};

export type ListedGrant = {
  extension_id: string;
  state: ExtGrantPhase;
  capabilities: string[];
  requested_capabilities: string[];
};

type GrantMod = Pick<
  ModRow,
  "name" | "title" | "manifest" | "user_id" | "team_id" | "shared"
> & { has_server?: boolean; has_local?: boolean };

export function modGrantScope(
  mod: Pick<ModRow, "user_id" | "team_id" | "shared">,
): string | null {
  if (mod.shared && mod.team_id) return `team:${mod.team_id}`;
  return mod.user_id ? `user:${mod.user_id}` : null;
}

function needsGrant(mod: GrantMod): boolean {
  return !!(
    mod.has_server ||
    mod.has_local ||
    mod.manifest?.server ||
    mod.manifest?.local
  );
}

export function grantRows(
  grants: readonly ListedGrant[],
  mods: readonly GrantMod[],
  workspace: string,
): GrantRow[] {
  const scoped = mods.filter((mod) => modGrantScope(mod) === workspace);
  const byName = new Map(scoped.map((mod) => [mod.name, mod]));
  const rows = new Map<string, GrantRow>();
  for (const mod of scoped)
    if (needsGrant(mod))
      rows.set(mod.name, {
        extensionId: mod.name,
        title: mod.title ?? mod.name,
        phase: "uninstalled",
        requested: serverCapabilitiesOf(mod.manifest ?? {}),
        approved: [],
      });
  for (const grant of grants) {
    const mod = byName.get(grant.extension_id);
    const restarting =
      grant.state === "uninstalled" || grant.state === "revoked";
    rows.set(grant.extension_id, {
      extensionId: grant.extension_id,
      title: mod?.title ?? grant.extension_id,
      phase: grant.state,
      requested:
        restarting && mod
          ? serverCapabilitiesOf(mod.manifest ?? {})
          : grant.requested_capabilities,
      approved: grant.capabilities,
    });
  }
  return [...rows.values()].sort((a, b) =>
    a.extensionId.localeCompare(b.extensionId),
  );
}

export function approveLedger(
  row: GrantRow,
  act: "approve" | "resume",
): SwitchLedger {
  const capabilities = act === "approve" ? row.requested : row.approved;
  return {
    name: row.title,
    subject: row.extensionId,
    shift:
      act === "approve" ? ["Requested", "Granted"] : ["Suspended", "Granted"],
    figures: [
      {
        value: String(capabilities.length),
        label: capabilities.length === 1 ? "capability" : "capabilities",
        tone: capabilities.length ? "warn" : undefined,
      },
    ],
    rows: [
      {
        k: "Capabilities",
        v: capabilities.length
          ? capabilities.length === 1
            ? capabilities[0]
            : `${capabilities.length} capabilities`
          : "None",
        list: capabilities.length > 1 ? capabilities : undefined,
        tone: capabilities.length ? "warn" : undefined,
      },
      { k: "Runs", v: "Sandboxed, on the relay" },
    ],
    stop: "Suspend or Revoke",
    confirm: act === "approve" ? `Approve ${row.title}` : `Resume ${row.title}`,
    keep: "Not now",
  };
}

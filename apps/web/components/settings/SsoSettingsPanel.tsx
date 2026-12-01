"use client";
import { useState } from "react";
import { useMutation } from "convex/react";
import { ConvexError } from "convex/values";
import type { FunctionReturnType } from "convex/server";
import { toast } from "sonner";
import { KeyRound, LifeBuoy } from "lucide-react";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import {
  RECOVERY_BYPASS_DEFAULT_MS,
  type SsoPhase,
  type SsoProtocol,
} from "@codecast/policy/sso-state";
import { useQueryNoThrow } from "../../hooks/useQueryNoThrow";
import { useCoarseNow, useNowWhen } from "../../hooks/useCoarseNow";
import { relativeTime } from "../../lib/entityDisplay";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { modernChip, modernPill, type ModernTone } from "../ui/modernLook";
import {
  ConsequentialSwitch,
  type SwitchLedger,
} from "../consequential/ConsequentialSwitch";
import { SettingsPanel, SettingsRow, SettingsSection } from "./ui";

type SsoConfig = NonNullable<
  FunctionReturnType<typeof api.teamSso.getTeamSsoConfig>
>;

const PHASE_LABEL: Record<SsoPhase, string> = {
  unconfigured: "Unconfigured",
  draft: "Draft",
  verified: "Verified",
  optional: "Optional",
  enforced: "Enforced",
  recovery_bypass: "Recovery bypass",
};

const PHASE_TONE: Record<SsoPhase, ModernTone> = {
  unconfigured: "neutral",
  draft: "yellow",
  verified: "cyan",
  optional: "blue",
  enforced: "green",
  recovery_bypass: "orange",
};

function ssoEnforceBlock(config: SsoConfig): string | null {
  if (
    config.phase !== "verified" &&
    config.phase !== "optional" &&
    config.phase !== "recovery_bypass"
  )
    return "Verify first";
  if (config.recovery_admins.length < 1) return "Add a recovery admin";
  if (config.domains.length < 1) return "Add a domain";
  return null;
}

const refusalText = (error: unknown) =>
  error instanceof ConvexError &&
  error.data &&
  typeof error.data === "object" &&
  "message" in error.data
    ? String((error.data as { message?: unknown }).message ?? "Refused")
    : error instanceof ConvexError && typeof error.data === "string"
      ? error.data
      : "Refused";

function formatLeft(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m ${String(s).padStart(2, "0")}s`;
}

function BypassCountdown({ until }: { until: number }) {
  const now = useCoarseNow(1000);
  return (
    <span className="tabular-nums" data-sso-bypass-left>
      {formatLeft(until - now)}
    </span>
  );
}

function PhaseBadge({ config }: { config: SsoConfig }) {
  return (
    <span
      className={modernPill({ tone: PHASE_TONE[config.phase] })}
      data-sso-phase={config.phase}
    >
      {PHASE_LABEL[config.phase]}
      {config.phase === "recovery_bypass" && config.bypass_until ? (
        <>
          {" · "}
          <BypassCountdown until={config.bypass_until} />
        </>
      ) : null}
    </span>
  );
}

function enforceLedger(config: SsoConfig): SwitchLedger {
  return {
    name: "SSO enforcement",
    subject: config.domains.join(", "),
    shift: [PHASE_LABEL[config.phase], "Enforced"],
    figures: [
      { value: String(config.domains.length), label: "domains" },
      {
        value: String(config.recovery_admins.length),
        label: "recovery admins",
      },
    ],
    rows: [
      { k: "Issuer", v: config.issuer_url ?? "" },
      { k: "Other sign-in", v: "Blocked", tone: "warn" },
      {
        k: "Recovery admins",
        v: String(config.recovery_admins.length),
        list: config.recovery_admins.map((a) => a.name ?? String(a._id)),
      },
    ],
    stop: "Switch to optional",
    confirm: "Enforce SSO",
    keep: "Cancel",
    blocked: ssoEnforceBlock(config) ?? undefined,
  };
}

function bypassLedger(config: SsoConfig): SwitchLedger {
  return {
    name: "Recovery bypass",
    subject: config.domains.join(", "),
    shift: ["Enforced", "Recovery bypass"],
    figures: [
      { value: `${RECOVERY_BYPASS_DEFAULT_MS / 3_600_000}h`, label: "window" },
      {
        value: String(config.recovery_admins.length),
        label: "admins admitted",
        tone: "warn",
      },
    ],
    rows: [
      {
        k: "Admitted",
        v: "Recovery admins only",
        list: config.recovery_admins.map((a) => a.name ?? String(a._id)),
      },
      { k: "Ends", v: "Automatically" },
    ],
    stop: "End bypass",
    confirm: "Start bypass",
    keep: "Cancel",
    blocked: config.viewer_is_recovery_admin
      ? undefined
      : "Recovery admins only",
  };
}

function disableLedger(config: SsoConfig): SwitchLedger {
  return {
    name: "SSO",
    subject: config.domains.join(", ") || "this team",
    shift: [PHASE_LABEL[config.phase], "Unconfigured"],
    figures: [{ value: String(config.domains.length), label: "domains" }],
    rows: [
      { k: "Configuration", v: "Cleared", tone: "bad" },
      { k: "Sign-in", v: "Any method" },
    ],
    confirm: "Disable SSO",
    keep: "Cancel",
  };
}

function DraftForm({
  config,
  onSave,
  busy,
}: {
  config: SsoConfig;
  onSave: (draft: {
    protocol: SsoProtocol;
    issuer_url: string;
    domains: string[];
    recovery_admin_ids: Id<"users">[];
    client_id?: string;
    client_secret?: string;
  }) => void;
  busy: boolean;
}) {
  const [protocol, setProtocol] = useState<SsoProtocol>(
    config.protocol ?? "oidc",
  );
  const [issuer, setIssuer] = useState(config.issuer_url ?? "");
  const [domains, setDomains] = useState(config.domains.join(", "));
  const [clientId, setClientId] = useState(config.client_id ?? "");
  const [clientSecret, setClientSecret] = useState("");
  const [recovery, setRecovery] = useState<Set<string>>(
    () => new Set(config.recovery_admins.map((a) => String(a._id))),
  );
  const toggle = (id: string) =>
    setRecovery((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  return (
    <form
      className="space-y-3 p-3"
      data-sso-draft-form
      onSubmit={(e) => {
        e.preventDefault();
        onSave({
          protocol,
          issuer_url: issuer.trim(),
          domains: domains
            .split(/[\s,]+/)
            .map((d) => d.trim())
            .filter(Boolean),
          recovery_admin_ids: [...recovery] as Id<"users">[],
          ...(clientId.trim()
            ? { client_id: clientId.trim() }
            : config.client_id
              ? { client_id: "" }
              : {}),
          ...(clientSecret ? { client_secret: clientSecret } : {}),
        });
      }}
    >
      <div className="flex gap-1.5" role="radiogroup" aria-label="Protocol">
        {(["oidc", "saml"] as const).map((p) => (
          <button
            key={p}
            type="button"
            role="radio"
            aria-checked={protocol === p}
            className={modernChip({ active: protocol === p })}
            onClick={() => setProtocol(p)}
            data-sso-protocol={p}
          >
            {p.toUpperCase()}
          </button>
        ))}
      </div>
      <Input
        aria-label="Issuer URL"
        placeholder="https://idp.example.com"
        value={issuer}
        onChange={(e) => setIssuer(e.target.value)}
        data-sso-issuer
      />
      <Input
        aria-label="Domains"
        placeholder="example.com"
        value={domains}
        onChange={(e) => setDomains(e.target.value)}
        data-sso-domains
      />
      <div className="grid grid-cols-2 gap-2">
        <Input
          aria-label="Client ID"
          placeholder="Client ID"
          value={clientId}
          onChange={(e) => setClientId(e.target.value)}
        />
        <Input
          aria-label="Client secret"
          type="password"
          autoComplete="off"
          placeholder={config.has_client_secret ? "Stored" : "Client secret"}
          value={clientSecret}
          onChange={(e) => setClientSecret(e.target.value)}
        />
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-meta text-sol-text-dim">Recovery admins</span>
        {config.team_admins.map((admin) => (
          <button
            key={admin._id}
            type="button"
            aria-pressed={recovery.has(String(admin._id))}
            className={modernChip({ active: recovery.has(String(admin._id)) })}
            onClick={() => toggle(String(admin._id))}
            data-sso-recovery-admin={admin._id}
          >
            {admin.name ?? admin._id}
          </button>
        ))}
      </div>
      <div className="flex justify-end">
        <Button type="submit" size="sm" disabled={busy} data-sso-save-draft>
          Save draft
        </Button>
      </div>
    </form>
  );
}

export function SsoSettingsPanel({ teamId }: { teamId: Id<"teams"> }) {
  const { data, error } = useQueryNoThrow(api.teamSso.getTeamSsoConfig, {
    team_id: teamId,
  });
  const bypassUntil =
    data?.phase === "recovery_bypass" ? data.bypass_until : null;
  const now = useNowWhen(
    (t) => (bypassUntil !== null && t >= bypassUntil ? "expired" : "open"),
    1000,
  );
  const config =
    data && bypassUntil !== null && now >= bypassUntil
      ? { ...data, phase: "enforced" as const, bypass_until: null }
      : data;
  const saveDraft = useMutation(api.teamSso.saveDraft);
  const recordVerification = useMutation(api.teamSso.recordVerification);
  const setEnforcementMode = useMutation(api.teamSso.setEnforcementMode);
  const startRecoveryBypass = useMutation(api.teamSso.startRecoveryBypass);
  const endRecoveryBypass = useMutation(api.teamSso.endRecoveryBypass);
  const disableSso = useMutation(api.teamSso.disableSso);
  const [busy, setBusy] = useState(false);

  const run = async (write: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    try {
      await write();
      if (done) toast.success(done);
    } catch (error) {
      toast.error(refusalText(error));
    } finally {
      setBusy(false);
    }
  };

  if (error)
    return (
      <SettingsPanel>
        <SettingsSection title="Single sign-on" icon={KeyRound}>
          <SettingsRow label="SSO unavailable">
            <span className="text-sol-red" data-sso-error>
              Could not load
            </span>
          </SettingsRow>
        </SettingsSection>
      </SettingsPanel>
    );
  if (config === undefined) return <SettingsPanel>{null}</SettingsPanel>;
  if (config === null)
    return (
      <SettingsPanel>
        <SettingsSection title="Single sign-on" icon={KeyRound}>
          <SettingsRow label="Team membership required" />
        </SettingsSection>
      </SettingsPanel>
    );

  const admin = config.viewer_is_admin;
  const phase = config.phase;
  const team = { team_id: teamId };
  const enforceBlock = ssoEnforceBlock(config);
  const relaxBlocked =
    (phase === "enforced" || phase === "recovery_bypass") &&
    config.recovery_admins.length > 0 &&
    !config.viewer_is_recovery_admin;
  const editable = admin && phase !== "enforced" && !relaxBlocked;

  return (
    <div data-sso-panel aria-busy={busy}>
      <SettingsPanel>
        <SettingsSection
          title="Single sign-on"
          icon={KeyRound}
          actions={<PhaseBadge config={config} />}
        >
          <SettingsRow label="Protocol">
            <span data-sso-protocol-value>
              {config.protocol?.toUpperCase() ?? "—"}
            </span>
          </SettingsRow>
          <SettingsRow label="Issuer">
            <span className="font-mono text-xs" data-sso-issuer-value>
              {config.issuer_url ?? "—"}
            </span>
          </SettingsRow>
          <SettingsRow label="Domains">
            <span className="flex flex-wrap gap-1" data-sso-domain-list>
              {config.domains.length === 0
                ? "—"
                : config.domains.map((d) => (
                    <span key={d} className={modernPill()}>
                      {d}
                    </span>
                  ))}
            </span>
          </SettingsRow>
          {admin && (
            <SettingsRow label="Recovery admins">
              <span
                className="tabular-nums"
                data-sso-recovery-count={config.recovery_admins.length}
                title={config.recovery_admins
                  .map((a) => a.name ?? a._id)
                  .join(", ")}
              >
                {config.recovery_admins.length}
              </span>
            </SettingsRow>
          )}
          <SettingsRow label="Verified">
            <span data-sso-verified>
              {relativeTime(config.verified_at) ?? "—"}
            </span>
          </SettingsRow>
          {admin && (
            <div
              className="flex flex-wrap items-center gap-2 border-t border-sol-border/30 p-3"
              data-sso-actions
            >
              {(phase === "draft" ||
                phase === "verified" ||
                phase === "optional" ||
                phase === "enforced" ||
                phase === "recovery_bypass") && (
                <>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    data-sso-verify
                    onClick={() =>
                      void run(() =>
                        recordVerification({ ...team, succeeded: true }),
                      )
                    }
                  >
                    Mark verified
                  </Button>
                  {phase !== "enforced" && phase !== "recovery_bypass" && (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      data-sso-verify-failed
                      onClick={() =>
                        void run(() =>
                          recordVerification({ ...team, succeeded: false }),
                        )
                      }
                    >
                      Mark failed
                    </Button>
                  )}
                </>
              )}
              {(phase === "verified" ||
                phase === "enforced" ||
                phase === "recovery_bypass" ||
                phase === "draft") && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy || phase === "draft" || relaxBlocked}
                  data-sso-optional
                  onClick={() =>
                    void run(() =>
                      setEnforcementMode({ ...team, mode: "optional" }),
                    )
                  }
                >
                  {phase === "draft"
                    ? "Optional: verify first"
                    : relaxBlocked
                      ? "Optional: recovery admins only"
                      : "Enable optional"}
                </Button>
              )}
              {phase !== "enforced" &&
                phase !== "recovery_bypass" &&
                phase !== "unconfigured" && (
                  <ConsequentialSwitch
                    on={false}
                    ledger={enforceLedger(config)}
                    onTurnOn={() =>
                      void run(
                        () => setEnforcementMode({ ...team, mode: "enforced" }),
                        "SSO enforced",
                      )
                    }
                    onTurnOff={() => {}}
                    trigger={({ press, reviewing }) => (
                      <Button
                        size="sm"
                        disabled={busy || enforceBlock !== null}
                        aria-haspopup="dialog"
                        aria-expanded={reviewing}
                        onClick={press}
                        data-sso-enforce
                      >
                        {enforceBlock
                          ? `Enforce: ${enforceBlock}`
                          : "Enforce SSO"}
                      </Button>
                    )}
                  />
                )}
              {phase === "enforced" && (
                <ConsequentialSwitch
                  on={false}
                  ledger={bypassLedger(config)}
                  onTurnOn={() =>
                    void run(() => startRecoveryBypass(team), "Bypass open")
                  }
                  onTurnOff={() => {}}
                  trigger={({ press, reviewing }) => (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy || !config.viewer_is_recovery_admin}
                      aria-haspopup="dialog"
                      aria-expanded={reviewing}
                      onClick={press}
                      data-sso-bypass-start
                    >
                      <LifeBuoy className="h-3.5 w-3.5" />
                      {config.viewer_is_recovery_admin
                        ? "Start recovery bypass"
                        : "Bypass: recovery admins only"}
                    </Button>
                  )}
                />
              )}
              {phase === "recovery_bypass" && (
                <Button
                  size="sm"
                  disabled={busy}
                  data-sso-bypass-end
                  onClick={() =>
                    void run(() => endRecoveryBypass(team), "Bypass ended")
                  }
                >
                  End recovery bypass
                </Button>
              )}
              {phase !== "unconfigured" && (
                <span className="ml-auto">
                  <ConsequentialSwitch
                    on={false}
                    ledger={disableLedger(config)}
                    onTurnOn={() =>
                      void run(() => disableSso(team), "SSO disabled")
                    }
                    onTurnOff={() => {}}
                    trigger={({ press, reviewing }) => (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy || relaxBlocked}
                        aria-haspopup="dialog"
                        aria-expanded={reviewing}
                        onClick={press}
                        data-sso-disable
                      >
                        {relaxBlocked
                          ? "Disable: recovery admins only"
                          : "Disable SSO"}
                      </Button>
                    )}
                  />
                </span>
              )}
            </div>
          )}
        </SettingsSection>
        {editable && (
          <SettingsSection title="Identity provider" padded={false}>
            <DraftForm
              key={config.updated_at ?? 0}
              config={config}
              busy={busy}
              onSave={(draft) =>
                void run(() => saveDraft({ ...team, ...draft }), "Draft saved")
              }
            />
          </SettingsSection>
        )}
      </SettingsPanel>
    </div>
  );
}

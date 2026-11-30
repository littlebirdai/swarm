import type {
  ProviderCapability,
  ProviderIdentity,
} from "@codecast/provider-contract";

export interface AcpProfile {
  readonly binary: string;
  readonly args: readonly string[];
  readonly capabilities: readonly ProviderCapability[];
  readonly updateMethods?: readonly string[];
}

export const GROK_ACP_PROFILE: AcpProfile = {
  binary: "grok",
  args: ["agent", "stdio"],
  capabilities: ["own", "interrupt", "prompts", "resume"],
  updateMethods: ["_x.ai/session/update"],
};

export function resolveAcpProfile(
  provider: ProviderIdentity,
  override?: AcpProfile,
): AcpProfile | undefined {
  if (override) return override;
  if (provider.agent === "grok" && provider.version === "1.0.13")
    return GROK_ACP_PROFILE;
  return undefined;
}

export function acpCommand(
  profile: AcpProfile,
): readonly [string, ...string[]] {
  return [profile.binary, ...profile.args];
}

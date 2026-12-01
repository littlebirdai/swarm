import type {
  ProviderCapability,
  ProviderIdentity,
} from "@codecast/provider-contract";

import { MIN_PROVIDER_VERSIONS, isSupportedProviderVersion } from "./version";

export interface AcpProfile {
  readonly provider: ProviderIdentity;
  readonly binary: string;
  readonly args: readonly string[];
  readonly capabilities: readonly ProviderCapability[];
  readonly updateMethods?: readonly string[];
}

export const GROK_ACP_PROFILE: AcpProfile = {
  provider: { agent: "grok", version: MIN_PROVIDER_VERSIONS.grok },
  binary: "grok",
  args: ["agent", "stdio"],
  capabilities: ["own", "interrupt", "prompts", "resume"],
  updateMethods: ["_x.ai/session/update"],
};

export function resolveAcpProfile(
  provider: ProviderIdentity,
  override?: AcpProfile,
): AcpProfile | undefined {
  if (override)
    return override.provider.agent === provider.agent &&
      override.provider.version === provider.version
      ? override
      : undefined;
  if (
    provider.agent === "grok" &&
    isSupportedProviderVersion("grok", provider.version)
  )
    return GROK_ACP_PROFILE;
  return undefined;
}

export function acpCommand(
  profile: AcpProfile,
): readonly [string, ...string[]] {
  return [profile.binary, ...profile.args];
}

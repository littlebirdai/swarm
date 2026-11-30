import {
  OWNED_AGENTS,
  type OwnedAgent,
} from "@codecast/agent-clients/executionBinding";
import { describeVersionCheck } from "./owned-agent-version.js";
import {
  profileHandles,
  type OwnedRuntimeProfile,
} from "./owned-runtime-profile.js";
import type { EnsureBindingRequest } from "./types.js";

export class OwnedProfileSet {
  private readonly ready = new Set<OwnedAgent>();
  private checking?: Promise<void>;

  constructor(
    private readonly profiles: readonly OwnedRuntimeProfile[],
    private readonly log: (message: string) => void,
  ) {
    for (const profile of profiles)
      if (!profile.checkVersion) this.ready.add(profile.agent);
  }

  ownedAgents(): OwnedAgent[] {
    return OWNED_AGENTS.filter((agent) => this.ready.has(agent));
  }

  select(request: EnsureBindingRequest): OwnedRuntimeProfile | undefined {
    return this.profiles.find(
      (profile) =>
        this.ready.has(profile.agent) && profileHandles(profile, request),
    );
  }

  checkVersions(): Promise<void> {
    return (this.checking ??= Promise.all(
      this.profiles.map(async (profile) => {
        if (!profile.checkVersion) return;
        const check = await profile.checkVersion();
        this.log(
          `[owned-${profile.agent}] ${describeVersionCheck(profile.agent, profile.provider.version, check)}`,
        );
        if (check.status === "match") this.ready.add(profile.agent);
      }),
    ).then(() => {}));
  }
}

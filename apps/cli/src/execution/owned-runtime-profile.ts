import {
  FENCED_RUNTIME_CAPABILITIES,
  OWNED_AGENTS,
  OWNED_RUNTIMES,
  ownedRuntimeHandle,
  type OwnedAgent,
  type ReadyBinding,
} from "@codecast/agent-clients/executionBinding";
import {
  STEER_BATON_CAPABILITY,
  type CanonicalEvent,
  type EdgeJson,
} from "@codecast/edge-contract";
import type { ProviderOwnedSession } from "@codecast/provider-adapter";
import type {
  DeliveryReceiptJournal,
  ResumeSpec,
  StartSpec,
} from "@codecast/provider-contract";
import type { RuntimeDriver } from "./driver.js";
import type {
  EnsureBindingRequest,
  RuntimeStartRequest,
  RuntimeStartResult,
} from "./types.js";

export type OwnedReopen = {
  readonly checkpoint: string;
  readonly resume: boolean;
  readonly options: EdgeJson;
};

export type OwnedStart = {
  readonly session?: ProviderOwnedSession;
  readonly result: RuntimeStartResult;
};

export interface OwnedRuntimeProfile {
  readonly agent: OwnedAgent;
  readonly provider: { readonly agent: OwnedAgent; readonly version: string };
  readonly isolation: string;
  readonly displaysMessages: boolean;
  readonly checkVersion:
    | (() => Promise<{ owned: boolean; message: string }>)
    | null;
  command(): readonly [string, ...string[]];
  observe(binding: ReadyBinding, event: CanonicalEvent): Promise<void>;
  receiptJournal?(journal: DeliveryReceiptJournal): DeliveryReceiptJournal;
  beforeSteer(
    binding: ReadyBinding,
    delivery: { readonly deliveryId: string; readonly text: string },
  ): void;
  start(
    request: RuntimeStartRequest,
    open: (spec: StartSpec) => Promise<ProviderOwnedSession>,
  ): Promise<OwnedStart>;
  reopen(
    binding: ReadyBinding,
    request: EnsureBindingRequest,
  ): Promise<OwnedReopen>;
}

export function reopenSpec(
  reopen: OwnedReopen,
  scope: StartSpec,
  inDoubtDeliveryIds: readonly string[],
): StartSpec | ResumeSpec {
  return reopen.resume
    ? { ...scope, checkpoint: reopen.checkpoint, inDoubtDeliveryIds }
    : scope;
}

export function isOwnedBinding(binding: ReadyBinding): boolean {
  return (
    ownedRuntimeHandle(
      binding.actualAgent,
      binding.transport,
      binding.handle,
    ) !== undefined
  );
}

export function profileOwns(
  profile: OwnedRuntimeProfile,
  binding: ReadyBinding,
): boolean {
  return (
    ownedRuntimeHandle(
      binding.actualAgent,
      binding.transport,
      binding.handle,
    ) === profile.agent
  );
}

export function profileHandles(
  profile: OwnedRuntimeProfile,
  request: EnsureBindingRequest,
): boolean {
  const { requestedAgent, transport } = request.target;
  return (
    request.requiredCapabilities.includes(STEER_BATON_CAPABILITY) &&
    requestedAgent === profile.agent &&
    transport === OWNED_RUNTIMES[profile.agent].transport
  );
}

export function ownedLabel(agent: OwnedAgent): string {
  return agent === "codex" ? "Codex" : "Claude";
}

export function ownedFailureCode(agent: OwnedAgent, reason: string): string {
  return `OWNED_${agent.toUpperCase()}_${reason}`;
}

export function ownedOnlyDriver(agent: OwnedAgent): RuntimeDriver {
  const refused = {
    state: "failed-before-effect" as const,
    failure: {
      code: ownedFailureCode(agent, "REQUIRES_OWNED_RUNTIME"),
      message: `This ${ownedLabel(agent)} transport runs only owned sessions`,
    },
  };
  return {
    id: `${agent}-${OWNED_RUNTIMES[agent].transport}-owned-only-v1`,
    transport: OWNED_RUNTIMES[agent].transport,
    supportedAgents: new Set([agent]),
    capabilities: [...FENCED_RUNTIME_CAPABILITIES],
    start: async () => refused,
    adopt: async () => ({ state: "missing" }),
    deliver: async () => refused,
    stop: async () => {},
    quarantine: async () => {},
  };
}

export const OWNED_VERSION_TIMEOUT_MS = 10_000;

export class OwnedProfileSet {
  private readonly ready = new Set<OwnedAgent>();
  private readonly profiles: OwnedRuntimeProfile[];
  private checking?: Promise<void>;

  constructor(
    immediate: readonly OwnedRuntimeProfile[],
    private readonly gated: () => Promise<readonly OwnedRuntimeProfile[]>,
    private readonly log: (message: string) => void,
  ) {
    this.profiles = [...immediate];
    for (const profile of immediate) this.ready.add(profile.agent);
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
    return (this.checking ??= this.gated().then((gated) =>
      Promise.all(
        gated.map(async (profile) => {
          const check = await profile.checkVersion?.();
          if (!check) return;
          this.log(`[owned-${profile.agent}] ${check.message}`);
          if (!check.owned) return;
          this.profiles.push(profile);
          this.ready.add(profile.agent);
        }),
      ).then(() => {}),
    ));
  }
}

import type { OwnedAccount } from "./provider-env.js";
import type { AgentClientId } from "@codecast/agent-clients/agentClients";
import type {
  OwnedAgent,
  OwnedAgentStatus,
  ReadyBinding,
  RuntimeCapability,
  RuntimeTransport,
} from "@codecast/agent-clients/executionBinding";
import {
  deliveryMatchesPermit,
  FENCED_RUNTIME_CAPABILITIES,
  OWNED_AGENTS,
  OWNED_RUNTIMES,
  ownedRuntimeHandle,
  readyBindingMatchesPermit,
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
import type { OwnedGateState } from "./owned-agent-version.js";
import type {
  DriverDeliveryResult,
  EnsureBindingRequest,
  RuntimeAdoptionRequest,
  RuntimeAdoptionResult,
  RuntimeDeliveryRequest,
  RuntimeStartRequest,
  RuntimeStartResult,
} from "./types.js";
import { ExecutionCoordinatorError } from "./types.js";

export interface RuntimeDriver {
  readonly id: string;
  readonly transport: RuntimeTransport;
  readonly supportedAgents: ReadonlySet<AgentClientId>;
  readonly capabilities: readonly RuntimeCapability[];

  start(request: RuntimeStartRequest): Promise<RuntimeStartResult>;
  /**
   * `missing` is a proof, not a convenience fallback: the driver inspected its
   * complete managed namespace and found no exact runtime. Any lookup failure or
   * incomplete/uncertain inspection must return `unknown` and block startup.
   */
  adopt(request: RuntimeAdoptionRequest): Promise<RuntimeAdoptionResult>;
  deliver(request: RuntimeDeliveryRequest): Promise<DriverDeliveryResult>;
  stop(binding: ReadyBinding): Promise<void>;
  /** Make a stale/ambiguous runtime unreachable by this driver's delivery path. */
  quarantine(binding: ReadyBinding, reason: string): Promise<void>;
}

function driverKey(agent: AgentClientId, transport: RuntimeTransport): string {
  return `${agent}\u0000${transport}`;
}

/** Exact `(requested agent, transport)` lookup. There is intentionally no fallback. */
export class RuntimeDriverRegistry {
  private readonly drivers = new Map<string, RuntimeDriver>();

  constructor(drivers: readonly RuntimeDriver[] = []) {
    for (const driver of drivers) this.register(driver);
  }

  register(driver: RuntimeDriver): void {
    if (driver.supportedAgents.size === 0) {
      throw new TypeError(`Runtime driver ${driver.id} supports no agents`);
    }
    for (const agent of driver.supportedAgents) {
      const key = driverKey(agent, driver.transport);
      if (this.drivers.has(key)) {
        throw new TypeError(
          `Duplicate runtime driver for ${agent}/${driver.transport}`,
        );
      }
      this.drivers.set(key, driver);
    }
  }

  supports(
    agent: AgentClientId,
    transport: RuntimeTransport,
    capability: RuntimeCapability,
  ): boolean {
    return (
      this.drivers
        .get(driverKey(agent, transport))
        ?.capabilities.includes(capability) === true
    );
  }

  resolve(agent: AgentClientId, transport: RuntimeTransport): RuntimeDriver {
    const driver = this.drivers.get(driverKey(agent, transport));
    if (!driver) {
      throw new ExecutionCoordinatorError(
        "RUNTIME_DRIVER_NOT_FOUND",
        `No fenced runtime driver is registered for ${agent}/${transport}`,
      );
    }
    return driver;
  }
}

export function assertRuntimeDeliveryFence(
  request: RuntimeDeliveryRequest,
): void {
  if (!readyBindingMatchesPermit(request.binding, request.permit)) {
    throw new ExecutionCoordinatorError(
      "BINDING_FENCE_MISMATCH",
      "Ready binding does not match the started delivery permit",
    );
  }
  if (!deliveryMatchesPermit(request.delivery, request.permit)) {
    throw new ExecutionCoordinatorError(
      "BINDING_FENCE_MISMATCH",
      "Delivery identity does not match the started delivery permit",
    );
  }
}

export type OwnedWorktreeInfo = {
  readonly name: string;
  readonly branch: string;
  readonly path: string;
};

export type OwnedReopen = {
  readonly checkpoint: string;
  readonly resume: boolean;
  readonly cwd?: string;
  readonly worktree?: OwnedWorktreeInfo;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly account?: OwnedAccount;
  readonly options?: EdgeJson;
};

export type OwnedStart = {
  readonly session?: ProviderOwnedSession;
  readonly cwd?: string;
  readonly worktree?: OwnedWorktreeInfo;
  readonly result: RuntimeStartResult;
};

export interface OwnedRuntimeProfile {
  readonly agent: OwnedAgent;
  readonly provider: { readonly agent: OwnedAgent; readonly version: string };
  readonly isolation: string;
  readonly displaysMessages: boolean;
  readonly checkVersion:
    | ((signal: AbortSignal) => Promise<OwnedGateState>)
    | null;
  readonly versionStamp?: () => string;
  command(): readonly [string, ...string[]];
  observe(binding: ReadyBinding, event: CanonicalEvent): Promise<void>;
  receiptJournal?(
    journal: DeliveryReceiptJournal,
    epoch: number,
  ): DeliveryReceiptJournal;
  close?(conversationId: string, epoch: number): Promise<void>;
  beforeSteer(
    binding: ReadyBinding,
    delivery: { readonly deliveryId: string; readonly text: string },
  ): void;
  start(
    request: RuntimeStartRequest,
    open: (
      spec: StartSpec,
      account?: OwnedAccount,
    ) => Promise<ProviderOwnedSession>,
  ): Promise<OwnedStart>;
  reopen(
    binding: ReadyBinding,
    request: EnsureBindingRequest,
    provisionalWorktree?: OwnedWorktreeInfo,
  ): Promise<OwnedReopen>;
}

export function reopenSpec(
  reopen: OwnedReopen,
  scope: StartSpec,
  inDoubtDeliveryIds: readonly string[],
): StartSpec | ResumeSpec {
  const floored = { ...scope, turnFloor: scope.afterSeq };
  return reopen.resume
    ? { ...floored, checkpoint: reopen.checkpoint, inDoubtDeliveryIds }
    : floored;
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

const OWNED_LABELS: Readonly<Record<OwnedAgent, string>> = {
  codex: "Codex",
  claude: "Claude",
  grok: "Grok",
  antigravity: "Antigravity",
};

export function ownedLabel(agent: OwnedAgent): string {
  return OWNED_LABELS[agent];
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

type AgentGate = {
  state: OwnedGateState;
  stamp?: string;
  profile?: OwnedRuntimeProfile;
  message?: string;
  checking?: Promise<void>;
  abort?: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  settledAt: number;
  retryAfter: number;
  delay: number;
};

export class OwnedProfileSet {
  private readonly gates = new Map<OwnedAgent, AgentGate>();
  private loading?: Promise<void>;
  private loadTimer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  onChange: () => void = () => {};

  constructor(
    immediate: readonly OwnedRuntimeProfile[],
    private readonly gated: () => Promise<readonly OwnedRuntimeProfile[]>,
    private readonly log: (message: string) => void,
  ) {
    for (const agent of OWNED_AGENTS) {
      const profile = immediate.find((candidate) => candidate.agent === agent);
      this.gates.set(agent, {
        profile,
        settledAt: 0,
        retryAfter: 0,
        delay: 5_000,
        state:
          profile && !profile.checkVersion
            ? { status: "supported", version: profile.provider.version }
            : { status: "unknown" },
      });
    }
  }

  gateState(agent: OwnedAgent): OwnedGateState {
    return this.gates.get(agent)!.state;
  }

  ownedAgents(): OwnedAgent[] {
    return OWNED_AGENTS.filter(
      (agent) => this.gateState(agent).status === "supported",
    );
  }

  agentStatuses(): OwnedAgentStatus[] {
    return OWNED_AGENTS.map((agent) => {
      const { state } = this.gates.get(agent)!;
      const status =
        state.status === "supported"
          ? "owned"
          : state.status === "unknown"
            ? "probing"
            : state.status;
      const message =
        status === "failed" || status === "unsupported"
          ? this.gates.get(agent)!.message
          : undefined;
      return { agent, status, ...(message ? { message } : {}) };
    });
  }

  select(request: EnsureBindingRequest): OwnedRuntimeProfile | undefined {
    if (this.stopped) return;
    const gate = [...this.gates.values()].find(
      ({ profile }) => profile && profileHandles(profile, request),
    );
    if (!gate?.profile || gate.state.status !== "supported") return;
    if (
      gate.profile.checkVersion &&
      gate.profile.versionStamp &&
      gate.profile.versionStamp() !== gate.stamp
    ) {
      void this.checkVersions().catch((error) => this.log(String(error)));
      return;
    }
    const { profile, stamp } = gate;
    return {
      ...profile,
      provider: { agent: profile.agent, version: gate.state.version },
      command: () => {
        if (
          profile.checkVersion &&
          profile.versionStamp &&
          profile.versionStamp() !== stamp
        ) {
          void this.checkVersions().catch((error) => this.log(String(error)));
          throw new Error(
            `Owned launch failed: the installed ${ownedLabel(profile.agent)} version changed`,
          );
        }
        return profile.command();
      },
    };
  }

  async checkVersions(): Promise<void> {
    if (this.stopped) return;
    const missing = [...this.gates.values()].filter(
      (gate) => !gate.profile && performance.now() >= gate.retryAfter,
    );
    if (missing.length) {
      this.loading ??= this.gated()
        .then((profiles) => {
          for (const profile of profiles) {
            const gate = this.gates.get(profile.agent)!;
            gate.profile ??= profile;
          }
          for (const gate of missing)
            if (!gate.profile) gate.retryAfter = Infinity;
        })
        .catch(async (error) => {
          const { transitionGate } = await import("./owned-agent-version.js");
          if (this.stopped) return;
          for (const gate of missing) {
            const detail =
              error instanceof Error ? error.message : String(error);
            gate.state = transitionGate(gate.state, {
              status: "failed",
              reason: "probe-error",
              detail,
            });
            gate.message = detail;
            this.log(
              `[owned-runtime] could not load the owned profiles: ${detail}`,
            );
            this.backoff(gate);
          }
          this.onChange();
          this.loadTimer = setTimeout(
            () => void this.checkVersions(),
            Math.min(...missing.map(({ retryAfter }) => retryAfter)) -
              performance.now(),
          );
          this.loadTimer.unref();
        })
        .finally(() => {
          this.loading = undefined;
        });
      await this.loading;
    }
    await Promise.all(
      [...this.gates.values()].map((gate) => this.checkAgent(gate)),
    );
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.loadTimer);
    for (const gate of this.gates.values()) {
      gate.abort?.abort();
      clearTimeout(gate.timer);
    }
  }

  private backoff(gate: AgentGate): void {
    gate.settledAt = performance.now();
    gate.retryAfter = gate.settledAt + gate.delay;
    gate.delay = Math.min(60_000, gate.delay * 2);
  }

  private async checkAgent(gate: AgentGate): Promise<void> {
    const profile = gate.profile;
    if (this.stopped || !profile || gate.checking) return gate.checking;
    const stamp = profile.checkVersion ? profile.versionStamp?.() : undefined;
    const changed = gate.state.status !== "unknown" && stamp !== gate.stamp;
    if (
      !changed &&
      (gate.state.status === "supported" ||
        gate.state.status === "unsupported" ||
        performance.now() < gate.retryAfter)
    )
      return;
    if (changed) {
      gate.delay = 5_000;
      gate.retryAfter = 0;
      clearTimeout(gate.timer);
    }
    gate.checking = (async () => {
      const { transitionGate, describeOwnedGateState, ownedVersionIsExact } =
        await import("./owned-agent-version.js");
      if (this.stopped) return;
      if (changed)
        gate.state = transitionGate(gate.state, { status: "unknown" });
      gate.state = transitionGate(gate.state, { status: "probing" });
      gate.stamp = stamp;
      gate.abort = new AbortController();
      gate.abort.signal.addEventListener(
        "abort",
        () => {
          gate.state = transitionGate(gate.state, { status: "unknown" });
        },
        { once: true },
      );
      this.onChange();
      let next: OwnedGateState;
      try {
        next = (await profile.checkVersion?.(gate.abort.signal)) ?? {
          status: "supported",
          version: profile.provider.version,
        };
      } catch (error) {
        next = {
          status: "failed",
          reason: "probe-error",
          detail: String(error),
        };
      }
      if (this.stopped) return;
      if (profile.checkVersion && profile.versionStamp?.() !== stamp) {
        gate.state = transitionGate(gate.state, { status: "unknown" });
        gate.timer = setTimeout(() => void this.checkAgent(gate), 0);
      } else {
        gate.state = transitionGate(gate.state, next);
        gate.settledAt = performance.now();
        if (next.status === "failed") {
          this.backoff(gate);
          gate.timer = setTimeout(
            () => void this.checkAgent(gate),
            gate.retryAfter - performance.now(),
          );
        } else {
          gate.delay = 5_000;
          gate.retryAfter = 0;
        }
        gate.message = describeOwnedGateState(
          ownedLabel(profile.agent),
          profile.provider.version,
          next,
          ownedVersionIsExact(profile.agent),
        );
        this.log(`[owned-${profile.agent}] ${gate.message}`);
      }
      gate.timer?.unref();
      this.onChange();
    })().finally(() => {
      gate.checking = undefined;
      gate.abort = undefined;
    });
    return gate.checking;
  }
}

export function requireOwnedProfile(
  profile: OwnedRuntimeProfile | undefined,
): OwnedRuntimeProfile {
  if (!profile) throw new Error("Owned pilot has no runtime profile");
  return profile;
}

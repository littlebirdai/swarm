import type { AgentClientId } from "@codecast/agent-clients/agentClients";
import type {
  OwnedAgent,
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
  readonly options: EdgeJson;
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
  readonly checkVersion: (() => Promise<OwnedGateState>) | null;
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
  private readonly gates = new Map<OwnedAgent, OwnedGateState>();
  private readonly unsupportedMessages = new Map<OwnedAgent, string>();
  private readonly profiles: OwnedRuntimeProfile[];
  private checking?: Promise<void>;
  private complete = false;
  private retryAfter = 0;
  private retryDelayMs = 5_000;

  constructor(
    immediate: readonly OwnedRuntimeProfile[],
    private readonly gated: () => Promise<readonly OwnedRuntimeProfile[]>,
    private readonly log: (message: string) => void,
  ) {
    this.profiles = [...immediate];
    for (const agent of OWNED_AGENTS)
      this.gates.set(agent, { status: "unknown" });
    for (const profile of immediate) {
      this.ready.add(profile.agent);
      this.gates.set(profile.agent, {
        status: "supported",
        version: profile.provider.version,
      });
    }
  }

  gateState(agent: OwnedAgent): OwnedGateState {
    return this.gates.get(agent) ?? { status: "unknown" };
  }

  ownedAgents(): OwnedAgent[] {
    return OWNED_AGENTS.filter((agent) => this.ready.has(agent));
  }

  unsupportedAgents(): Array<{ agent: OwnedAgent; message: string }> {
    const out: Array<{ agent: OwnedAgent; message: string }> = [];
    for (const agent of OWNED_AGENTS) {
      const message = this.unsupportedMessages.get(agent);
      if (message && this.gateState(agent).status === "unsupported") {
        out.push({ agent, message });
      }
    }
    return out;
  }

  select(request: EnsureBindingRequest): OwnedRuntimeProfile | undefined {
    return this.profiles.find(
      (profile) =>
        this.ready.has(profile.agent) && profileHandles(profile, request),
    );
  }

  checkVersions(now: number = Date.now()): Promise<void> {
    if (this.complete) return Promise.resolve();
    if (this.checking) return this.checking;
    if (now < this.retryAfter) return Promise.resolve();
    const run = this.loadGated()
      .then((done) => {
        if (done) {
          this.complete = true;
          this.retryAfter = 0;
          this.retryDelayMs = 5_000;
        } else {
          this.retryAfter = now + this.retryDelayMs;
          this.retryDelayMs = Math.min(this.retryDelayMs * 2, 60_000);
        }
      })
      .catch(() => {
        this.retryAfter = now + this.retryDelayMs;
        this.retryDelayMs = Math.min(this.retryDelayMs * 2, 60_000);
      })
      .finally(() => {
        if (this.checking === run) this.checking = undefined;
      });
    this.checking = run;
    return run;
  }

  private async setGate(
    agent: OwnedAgent,
    next: OwnedGateState,
  ): Promise<void> {
    const { transitionGate } = await import("./owned-agent-version.js");
    this.gates.set(agent, transitionGate(this.gateState(agent), next));
  }

  private async loadGated(): Promise<boolean> {
    let gated: readonly OwnedRuntimeProfile[];
    try {
      gated = await this.gated();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      for (const agent of OWNED_AGENTS) {
        const current = this.gateState(agent);
        if (current.status === "unknown" || current.status === "failed") {
          await this.setGate(agent, {
            status: "failed",
            reason: "probe-error",
            detail,
          });
        }
      }
      this.log(`[owned-runtime] could not load the owned profiles: ${detail}`);
      return false;
    }
    const checked = await Promise.all(
      gated.map((profile) => this.admit(profile)),
    );
    return checked.every(Boolean);
  }

  private async admit(profile: OwnedRuntimeProfile): Promise<boolean> {
    const current = this.gateState(profile.agent);
    if (
      this.ready.has(profile.agent) ||
      current.status === "supported" ||
      current.status === "unsupported"
    )
      return true;
    await this.setGate(profile.agent, { status: "probing" });
    try {
      const state = await profile.checkVersion?.();
      if (!state) {
        await this.setGate(profile.agent, {
          status: "supported",
          version: profile.provider.version,
        });
      } else {
        await this.setGate(profile.agent, state);
        const { describeOwnedGateState } =
          await import("./owned-agent-version.js");
        const label =
          profile.agent === "claude"
            ? "Claude Code"
            : ownedLabel(profile.agent);
        const message = describeOwnedGateState(
          label,
          profile.provider.version,
          state,
        );
        if (state.status === "unsupported") {
          this.unsupportedMessages.set(profile.agent, message);
        }
        this.log(`[owned-${profile.agent}] ${message}`);
        if (state.status === "failed") return false;
        if (state.status !== "supported") return true;
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const after = this.gateState(profile.agent);
      if (
        after.status === "unknown" ||
        after.status === "probing" ||
        after.status === "failed"
      ) {
        await this.setGate(profile.agent, {
          status: "failed",
          reason: "probe-error",
          detail,
        });
      }
      this.log(`[owned-${profile.agent}] version check failed: ${detail}`);
      return false;
    }
    this.profiles.push(profile);
    this.ready.add(profile.agent);
    return true;
  }
}

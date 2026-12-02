import type {
  AnswerRequest,
  ControlOutcome,
  DeliveryOutcome,
  InterruptRequest,
  ObservedSession,
  ObserveSpec,
  OpenOutcome,
  OwnedSession,
  ProviderAdapter as ProviderContract,
  ResumeSpec,
  StartSpec,
  SteerRequest,
} from "@codecast/provider-contract";
import { providerOffer, type ProviderAdapterOptions } from "./options";

export type {
  AppServerPromptDetails,
  ProviderAdapterOptions,
  RawProviderFrame,
} from "./options";
export {
  ACP_PROFILES,
  ANTIGRAVITY_ACP_PROFILE,
  GROK_ACP_PROFILE,
  acpCommand,
  type AcpProfile,
} from "./acp-profile";
export { claudeSendUuid } from "./claude-sdk-send-uuid";
export {
  MAX_EXCLUSIVE_PROVIDER_VERSIONS,
  ACP_PROVIDER_AGENTS,
  MIN_PROVIDER_VERSIONS,
  checkProviderVersion,
  isAcpProviderAgent,
  compareSemver,
  isSupportedProviderVersion,
  meetsMinVersion,
  parseSemver,
  type AcpProviderAgent,
  type SupportedProviderAgent,
  type VersionRangeResult,
} from "./version";

export interface ProviderOwnedSession extends OwnedSession {
  getProcessId?(): number | undefined;
  getUnknownPayloadCount(): number;
  checkLiveness?(signal?: AbortSignal): Promise<boolean>;
  processGone?(): boolean;
  terminate(): import("@codecast/provider-contract").CloseOutcome;
  getPendingPrompts?(): readonly { id: string; turn: string }[];
  steer(request: SteerRequest, signal?: AbortSignal): Promise<DeliveryOutcome>;
  interrupt(
    request: InterruptRequest,
    signal?: AbortSignal,
  ): Promise<ControlOutcome<"turn">>;
  answer(
    request: AnswerRequest,
    signal?: AbortSignal,
  ): Promise<ControlOutcome<"prompt">>;
}

export type AcpOwnedSession = ProviderOwnedSession;

export interface ProviderAdapterClient extends ProviderContract {
  observe(
    spec: ObserveSpec,
    signal?: AbortSignal,
  ): Promise<OpenOutcome<ObservedSession>>;
  start(
    spec: StartSpec,
    signal?: AbortSignal,
  ): Promise<OpenOutcome<ProviderOwnedSession>>;
  resume(
    spec: ResumeSpec,
    signal?: AbortSignal,
  ): Promise<OpenOutcome<ProviderOwnedSession>>;
  dispose(): Promise<void>;
}

export function createProviderAdapter(
  options: ProviderAdapterOptions,
): ProviderAdapterClient {
  let runtime: Promise<ProviderAdapterClient> | undefined;
  let disposing: Promise<void> | undefined;
  async function run<A>(
    operation: (adapter: ProviderAdapterClient) => Promise<A>,
    signal?: AbortSignal,
  ) {
    try {
      signal?.throwIfAborted();
      if (disposing) throw new Error("Provider adapter is disposed");
      runtime ??= import("./facade")
        .then(({ createEffectAdapter }) => createEffectAdapter(options))
        .catch((error: unknown) => {
          runtime = undefined;
          throw error;
        });
      const loaded = await runtime;
      signal?.throwIfAborted();
      if (disposing) throw new Error("Provider adapter is disposed");
      return await operation(loaded);
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    }
  }

  return {
    provider: providerOffer(options),
    observe: (spec, signal) =>
      run((adapter) => adapter.observe(spec, signal), signal),
    start: (spec, signal) =>
      run((adapter) => adapter.start(spec, signal), signal),
    resume: (spec, signal) =>
      run((adapter) => adapter.resume(spec, signal), signal),
    dispose: () =>
      (disposing ??=
        runtime?.then(
          (adapter) => adapter.dispose(),
          () => {},
        ) ?? Promise.resolve()),
  };
}

export { appServerWireAnswer } from "./app-server-prompts";
export { codexApprovalHook, codexHookListRefusal } from "./app-server-hooks";

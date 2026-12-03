import type {
  DeliveryReceiptJournal,
  InDoubt,
  ProviderCapability,
  ProviderIdentity,
  ProviderOffer,
  Refused,
  SessionScope,
  Unsupported,
} from "@codecast/provider-contract";
import { isSupportedProviderVersion } from "./version";
import { resolveAcpProfile, type AcpProfile } from "./acp-profile";
import type { TranscriptObservation } from "./transcript-source";

export interface RawProviderFrame {
  readonly session: SessionScope["session"];
  readonly run: SessionScope["run"];
  readonly line: string;
  readonly disposition: "decoded" | "replay" | "unknown";
  readonly base64Fragment?: { readonly index: number; readonly last: boolean };
}

export interface AppServerPromptDetails {
  readonly promptId: string;
  readonly requestKey: string;
  readonly method: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly rawInput?: unknown;
  readonly filePaths: readonly string[];
  readonly summary: string;
}

export interface ProviderAdapterOptions {
  readonly provider: ProviderIdentity;
  readonly command?: readonly [string, ...string[]];
  readonly acp?: AcpProfile;
  readonly receiptJournal?: DeliveryReceiptJournal;
  readonly uniquePromptIds?: boolean;
  readonly codexApprovalHookCommand?: string;
  readonly claudeProjectInstructions?: string;
  readonly approvalRunId?: string;
  readonly onClaudePrompt?: (prompt: AppServerPromptDetails) => void;
  readonly onAcpPrompt?: (prompt: AppServerPromptDetails) => void;
  readonly onAppServerPrompt?: (prompt: AppServerPromptDetails) => void;
  readonly onNoOpenTurnPrompt?: (
    prompt: AppServerPromptDetails,
  ) => Promise<void> | void;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly onProcessSpawn?: (pid: number) => Promise<void>;
  readonly retainRaw: (
    frame: RawProviderFrame,
    signal: AbortSignal,
  ) => Promise<void> | void;
  readonly onStderr?: (text: string) => void;
  readonly transcript?: TranscriptObservation;
}

const acpCapabilities = new Set<ProviderCapability>([
  "own",
  "interrupt",
  "prompts",
  "resume",
]);

export function providerOffer({
  provider,
  receiptJournal,
  acp,
}: ProviderAdapterOptions): ProviderOffer {
  if (process.platform === "win32") return { ...provider, capabilities: [] };
  if (
    !acp &&
    (provider.agent === "codex" || provider.agent === "claude") &&
    isSupportedProviderVersion(provider.agent, provider.version)
  ) {
    return {
      ...provider,
      capabilities: [
        "own",
        "steer-mid-turn",
        "interrupt",
        "prompts",
        "resume",
        ...(receiptJournal ? ["receipts" as const] : []),
      ],
    };
  }
  const profile = resolveAcpProfile(provider, acp);
  const base = [
    ...new Set(profile?.capabilities.filter((cap) => acpCapabilities.has(cap))),
  ];
  return {
    ...provider,
    capabilities:
      base.includes("own") && receiptJournal ? [...base, "receipts"] : base,
  };
}

export function unsupported(requires: Unsupported["requires"]): Unsupported {
  return { status: "unsupported", requires };
}

export function refused(code: string, message: string): Refused {
  return { status: "refused", code, message };
}

export function inDoubt<Reason extends InDoubt["reason"]>(
  reason: Reason,
  code: string,
  message: string,
): InDoubt & { reason: Reason } {
  return { status: "in-doubt", reason, code, message };
}

export const closed = { status: "closed" } as const;

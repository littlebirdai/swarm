import type {
  DeliveryReceiptJournal,
  InDoubt,
  ProviderIdentity,
  ProviderOffer,
  Refused,
  SessionScope,
  Unsupported,
} from "@codecast/provider-contract";
import { isSupportedProviderVersion } from "./version";

export interface RawProviderFrame {
  readonly session: SessionScope["session"];
  readonly run: SessionScope["run"];
  readonly line: string;
  readonly disposition: "decoded" | "replay" | "unknown";
  readonly base64Fragment?: { readonly index: number; readonly last: boolean };
}

export interface ProviderAdapterOptions {
  readonly provider: ProviderIdentity;
  readonly command?: readonly [string, ...string[]];
  readonly receiptJournal?: DeliveryReceiptJournal;
  readonly uniquePromptIds?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly onProcessSpawn?: (pid: number) => Promise<void>;
  readonly retainRaw: (
    frame: RawProviderFrame,
    signal: AbortSignal,
  ) => Promise<void> | void;
  readonly onStderr?: (text: string) => void;
}

export function providerOffer({
  provider,
  receiptJournal,
}: ProviderAdapterOptions): ProviderOffer {
  return {
    ...provider,
    capabilities:
      process.platform === "win32"
        ? []
        : provider.agent === "grok" &&
            isSupportedProviderVersion("grok", provider.version)
          ? ["own", "interrupt", "prompts", "resume"]
          : (provider.agent === "codex" &&
                isSupportedProviderVersion("codex", provider.version)) ||
              (provider.agent === "claude" &&
                isSupportedProviderVersion("claude", provider.version))
            ? [
                "own",
                "steer-mid-turn",
                "interrupt",
                "prompts",
                "resume",
                ...(receiptJournal ? ["receipts" as const] : []),
              ]
            : [],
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

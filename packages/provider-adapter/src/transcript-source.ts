import type { ObserveSpec, PaneInstance } from "@codecast/provider-contract";
import type { DurablePayload } from "./provider-events";

export interface TranscriptFileIdentity {
  readonly dev: number;
  readonly ino: number;
}

export interface TranscriptHandle {
  readonly identity: TranscriptFileIdentity;
  size(signal: AbortSignal): Promise<number>;
  read(
    position: number,
    length: number,
    signal: AbortSignal,
  ): Promise<Uint8Array>;
  close(): Promise<void>;
}

export interface TranscriptWatch {
  close(): void;
}

export interface TranscriptReader {
  identify(
    path: string,
    signal: AbortSignal,
  ): Promise<TranscriptFileIdentity | undefined>;
  open(
    path: string,
    signal: AbortSignal,
  ): Promise<TranscriptHandle | undefined>;
  watch(path: string, onChange: () => void): TranscriptWatch;
}

export interface TranscriptEntry {
  readonly id: string;
  readonly turn: string | null;
  readonly payload: DurablePayload;
}

export interface TranscriptDecoder {
  readonly framing: "lines" | "document";
  decode(text: string): readonly TranscriptEntry[];
}

export interface TranscriptPasteRequest {
  readonly session: ObserveSpec["session"];
  readonly run: ObserveSpec["run"];
  readonly pane_instance: PaneInstance;
  readonly fencing_token: string;
  readonly text: string;
}

export type TranscriptPasteResult =
  | { readonly status: "pasted" }
  | { readonly status: "pane-changed"; readonly pane_instance: number | null }
  | {
      readonly status: "failed";
      readonly code: string;
      readonly message: string;
    };

export interface TranscriptObservation {
  readonly reader: TranscriptReader;
  readonly decoder: (
    spec: ObserveSpec,
    position: { readonly turn: string | null },
  ) => TranscriptDecoder;
  readonly paste?: (
    request: TranscriptPasteRequest,
    signal: AbortSignal,
  ) => Promise<TranscriptPasteResult>;
  readonly pollMillis?: number;
}

export interface TranscriptObserveSpec extends ObserveSpec {
  readonly checkpoint?: string;
}

export interface TranscriptCheckpoint {
  readonly v: 1;
  readonly seq: number;
  readonly identity: TranscriptFileIdentity;
  readonly offset: number;
  readonly head: string;
  readonly turn: string | null;
  readonly recent: readonly string[];
}

const checkpointRecentLimit = 256;
export const dedupWindow = 4096;

export function encodeCheckpoint(checkpoint: TranscriptCheckpoint): string {
  return JSON.stringify({
    ...checkpoint,
    recent: checkpoint.recent.slice(-checkpointRecentLimit),
  });
}

const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function decodeCheckpoint(
  text: string,
): TranscriptCheckpoint | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const identity = record.identity as Record<string, unknown> | undefined;
  if (
    record.v !== 1 ||
    !count(record.seq) ||
    !count(record.offset) ||
    typeof record.head !== "string" ||
    !(record.turn === null || typeof record.turn === "string") ||
    !Array.isArray(record.recent) ||
    !record.recent.every((id) => typeof id === "string") ||
    typeof identity !== "object" ||
    identity === null ||
    !count(identity.dev) ||
    !count(identity.ino)
  )
    return undefined;
  return {
    v: 1,
    seq: record.seq,
    identity: { dev: identity.dev, ino: identity.ino },
    offset: record.offset,
    head: record.head,
    turn: record.turn,
    recent: record.recent as string[],
  };
}

export function sameFile(
  left: TranscriptFileIdentity | undefined,
  right: TranscriptFileIdentity | undefined,
) {
  return (
    left !== undefined &&
    right !== undefined &&
    left.dev === right.dev &&
    left.ino === right.ino
  );
}

export function recordWindow(limit = dedupWindow) {
  const seen = new Map<string, number>();
  return {
    has: (id: string) => seen.has(id),
    add(id: string, seq: number) {
      seen.delete(id);
      seen.set(id, seq);
      if (seen.size > limit) {
        const oldest = seen.keys().next();
        if (!oldest.done) seen.delete(oldest.value);
      }
    },
    through(seq: number) {
      const ids: string[] = [];
      for (const [id, at] of seen) if (at <= seq) ids.push(id);
      return ids;
    },
  };
}

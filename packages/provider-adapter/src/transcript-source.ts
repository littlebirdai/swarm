import type { ObserveSpec, PaneInstance } from "@codecast/provider-contract";
import type { DurablePayload } from "./provider-events";

export interface TranscriptFileIdentity {
  readonly dev: number;
  readonly ino: number;
}

export interface TranscriptFileState {
  readonly size: number;
  readonly modified: number;
}

export interface TranscriptHandle {
  readonly identity: TranscriptFileIdentity;
  stat(signal: AbortSignal): Promise<TranscriptFileState>;
  read(
    position: number,
    length: number,
    signal: AbortSignal,
  ): Promise<Uint8Array>;
  close(): Promise<void>;
}

export interface TranscriptWatch {
  close(): void | Promise<void>;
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
  readonly provesTurns: boolean;
  decode(
    text: string,
    position: { readonly offset: number },
  ): readonly TranscriptEntry[];
  reset?(): void;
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
  readonly anchors: readonly string[];
  readonly recent: readonly string[];
}

const checkpointRecentLimit = 256;
export const anchorLimit = 32;
export const dedupWindow = 4096;

export function encodeCheckpoint(checkpoint: TranscriptCheckpoint): string {
  return JSON.stringify({
    ...checkpoint,
    anchors: checkpoint.anchors.slice(-anchorLimit),
    recent: checkpoint.recent.slice(-checkpointRecentLimit),
  });
}

const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((id) => typeof id === "string");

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
    !strings(record.anchors) ||
    !strings(record.recent) ||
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
    anchors: record.anchors,
    recent: record.recent,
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

export function documentStart(
  entries: readonly TranscriptEntry[],
  anchors: readonly string[],
) {
  if (anchors.length === 0) return 0;
  const positions = new Map<string, number>();
  for (const [index, entry] of entries.entries())
    positions.set(entry.id, index);
  for (const anchor of [...anchors].reverse()) {
    const at = positions.get(anchor);
    if (at !== undefined) return at + 1;
  }
  return 0;
}

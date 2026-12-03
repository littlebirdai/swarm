import type {
  DurablePayload,
  TranscriptDecoder,
  TranscriptEntry,
  TranscriptHandle,
  TranscriptObservation,
  TranscriptObserveSpec,
  TranscriptPasteRequest,
  TranscriptPasteResult,
  TranscriptReader,
} from "../src";

interface FakeFile {
  ino: number;
  bytes: Uint8Array;
}

export function fakeTranscriptFiles() {
  const files = new Map<string, FakeFile>();
  const watchers = new Map<string, Set<() => void>>();
  const openHandles = new Set<TranscriptHandle>();
  const closedHandles: TranscriptHandle[] = [];
  let nextIno = 1;
  let failReads = 0;
  const encoder = new TextEncoder();

  const notify = (path: string) => {
    for (const listener of watchers.get(path) ?? []) listener();
  };

  const reader: TranscriptReader = {
    async identify(path) {
      const file = files.get(path);
      return file ? { dev: 1, ino: file.ino } : undefined;
    },
    async open(path) {
      const file = files.get(path);
      if (!file) return undefined;
      const handle: TranscriptHandle = {
        identity: { dev: 1, ino: file.ino },
        async size() {
          return file.bytes.length;
        },
        async read(position, length) {
          if (failReads > 0) {
            failReads -= 1;
            throw Object.assign(new Error("ENOENT: transient"), {
              code: "ENOENT",
            });
          }
          return file.bytes.slice(position, position + length);
        },
        async close() {
          openHandles.delete(handle);
          closedHandles.push(handle);
        },
      };
      openHandles.add(handle);
      return handle;
    },
    watch(path, onChange) {
      const listeners = watchers.get(path) ?? new Set();
      listeners.add(onChange);
      watchers.set(path, listeners);
      return {
        close() {
          listeners.delete(onChange);
        },
      };
    },
  };

  return {
    reader,
    openHandles,
    closedHandles,
    watcherCount: (path: string) => watchers.get(path)?.size ?? 0,
    failNextReads(count: number) {
      failReads = count;
    },
    create(path: string, text = "", silent = false) {
      files.set(path, { ino: nextIno++, bytes: encoder.encode(text) });
      if (!silent) notify(path);
    },
    append(path: string, text: string, silent = false) {
      const file = files.get(path);
      if (!file) throw new Error(`missing ${path}`);
      const added = encoder.encode(text);
      const bytes = new Uint8Array(file.bytes.length + added.length);
      bytes.set(file.bytes);
      bytes.set(added, file.bytes.length);
      file.bytes = bytes;
      if (!silent) notify(path);
    },
    replace(path: string, text: string) {
      const file = files.get(path);
      if (!file) throw new Error(`missing ${path}`);
      file.bytes = encoder.encode(text);
      notify(path);
    },
    remove(path: string, silent = false) {
      files.delete(path);
      if (!silent) notify(path);
    },
    notify,
  };
}

export interface FakeRecord {
  readonly id: string;
  readonly kind: "user" | "assistant" | "turn.started" | "turn.ended";
  readonly turn?: string;
  readonly text?: string;
}

export function line(record: FakeRecord) {
  return `${JSON.stringify(record)}\n`;
}

function entry(record: FakeRecord): TranscriptEntry {
  const turn = record.turn ?? null;
  const payload: DurablePayload =
    record.kind === "user"
      ? { kind: "message.user", body: { text: record.text ?? "", authors: [] } }
      : record.kind === "assistant"
        ? {
            kind: "message.assistant",
            body: { message_id: record.id, text: record.text ?? "" },
          }
        : record.kind === "turn.started"
          ? { kind: "turn.started", body: {} }
          : { kind: "turn.ended", body: { reason: "end_turn" } };
  return { id: record.id, turn, payload };
}

export const lineDecoder: TranscriptDecoder = {
  framing: "lines",
  decode(text) {
    if (!text.trim()) return [];
    try {
      return [entry(JSON.parse(text) as FakeRecord)];
    } catch {
      return [];
    }
  },
};

export const documentDecoder: TranscriptDecoder = {
  framing: "document",
  decode(text) {
    try {
      return (JSON.parse(text) as FakeRecord[]).map(entry);
    } catch {
      return [];
    }
  },
};

export const transcriptPath = "/sessions/one.jsonl";

export const observeSpec: TranscriptObserveSpec = {
  session: "session-1",
  run: 1,
  afterSeq: 0,
  transcript: transcriptPath,
};

export function pasteRecorder(
  result: TranscriptPasteResult = { status: "pasted" },
) {
  const requests: TranscriptPasteRequest[] = [];
  return {
    requests,
    paste: async (request: TranscriptPasteRequest) => {
      requests.push(request);
      return result;
    },
  };
}

export function observation(
  files: ReturnType<typeof fakeTranscriptFiles>,
  overrides: Partial<TranscriptObservation> = {},
): TranscriptObservation {
  return {
    reader: files.reader,
    decoder: () => lineDecoder,
    pollMillis: 50,
    ...overrides,
  };
}

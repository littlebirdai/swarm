export type EntryKind = "event" | "schedule" | "webhook" | "action";

export const ENTRY_KINDS: readonly EntryKind[] = [
  "event",
  "schedule",
  "webhook",
  "action",
];

export type ChildStartMessage = {
  readonly t: "start";
  readonly source: string;
  readonly kind: EntryKind;
  readonly name: string;
  readonly payload: string;
  readonly now: number;
  readonly cpuTimeoutMs: number;
  readonly maxMemoryBytes: number;
};

export type ParentReply = {
  readonly t: "reply";
  readonly id: number;
  readonly ok: boolean;
  readonly body: string;
};

export type ChildMessage =
  | { readonly t: "entered" }
  | { readonly t: "call"; readonly id: number; readonly body: string }
  | { readonly t: "log"; readonly text: string }
  | { readonly t: "done"; readonly value: string }
  | { readonly t: "error"; readonly message: string }
  | { readonly t: "memory"; readonly bytes: number };

export type BridgeCall =
  | {
      readonly method: "read";
      readonly params: {
        readonly collection: string;
        readonly query?: unknown;
      };
    }
  | {
      readonly method: "write";
      readonly params: { readonly collection: string; readonly doc: unknown };
    }
  | {
      readonly method: "net.fetch";
      readonly params: {
        readonly url: string;
        readonly method?: string;
        readonly headers?: Record<string, string>;
        readonly body?: string;
        readonly secret?: {
          readonly name: string;
          readonly header: string;
          readonly prefix?: string;
        };
      };
    }
  | { readonly method: "sessions.send"; readonly params: unknown }
  | { readonly method: "sessions.start"; readonly params: unknown };

export function encodeLine(message: unknown): string {
  return `${JSON.stringify(message)}\n`;
}

export function lineReader(onLine: (line: string) => void) {
  let buffer = "";
  const decoder = new TextDecoder();
  return (chunk: Uint8Array | string) => {
    buffer +=
      typeof chunk === "string"
        ? chunk
        : decoder.decode(chunk, { stream: true });
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim()) onLine(line);
      index = buffer.indexOf("\n");
    }
  };
}

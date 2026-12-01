export type HostChildStart = {
  readonly t: "start";
  readonly source: string;
  readonly heartbeatIntervalMs: number;
  readonly loadTimeoutMs: number;
};

export type HostParentMessage =
  | HostChildStart
  | {
      readonly t: "invoke";
      readonly id: number;
      readonly name: string;
      readonly payload: string;
    }
  | {
      readonly t: "reply";
      readonly id: number;
      readonly ok: boolean;
      readonly body: string;
    };

export type HostChildMessage =
  | { readonly t: "ready" }
  | { readonly t: "heartbeat"; readonly rss: number }
  | { readonly t: "call"; readonly id: number; readonly body: string }
  | {
      readonly t: "result";
      readonly id: number;
      readonly ok: boolean;
      readonly body: string;
    }
  | { readonly t: "log"; readonly text: string };

export type HostCall =
  | { readonly method: "fs.read"; readonly params: { readonly path: string } }
  | {
      readonly method: "fs.write";
      readonly params: { readonly path: string; readonly text: string };
    }
  | { readonly method: "fs.list"; readonly params: { readonly path: string } }
  | {
      readonly method: "exec";
      readonly params: {
        readonly command: string;
        readonly args: readonly string[];
      };
    }
  | {
      readonly method: "net.fetch";
      readonly params: {
        readonly url: string;
        readonly method?: string;
        readonly headers?: Record<string, string>;
        readonly body?: string;
      };
    }
  | {
      readonly method: "provider.run";
      readonly params: { readonly agent: string; readonly input: unknown };
    };

export function encodeLine(message: unknown): string {
  return `${JSON.stringify(message)}\n`;
}

export function lineReader(onLine: (line: string) => void) {
  let buffer = "";
  const decoder = new TextDecoder();
  return (chunk: Uint8Array) => {
    buffer += decoder.decode(chunk, { stream: true });
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim()) onLine(line);
      index = buffer.indexOf("\n");
    }
  };
}

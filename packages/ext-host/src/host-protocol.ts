export const HOST_METHODS = [
  "fs.read",
  "fs.write",
  "fs.list",
  "exec",
  "net.fetch",
  "provider.run",
  "codecast.call",
] as const;

export type HostMethod = (typeof HOST_METHODS)[number];

export type HostChildStart = {
  readonly t: "start";
  readonly source: string;
  readonly heartbeatIntervalMs: number;
  readonly turnTimeoutMs: number;
  readonly maxGuestMemoryBytes: number;
  readonly now: number;
};

export type HostParentMessage =
  | HostChildStart
  | {
      readonly t: "invoke";
      readonly id: number;
      readonly name: string;
      readonly payload: string;
      readonly now: number;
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
  | {
      readonly t: "call";
      readonly id: number;
      readonly method: string;
      readonly args: string;
    }
  | {
      readonly t: "result";
      readonly id: number;
      readonly ok: boolean;
      readonly body: string;
    }
  | { readonly t: "log"; readonly text: string }
  | { readonly t: "exceeded"; readonly reason: string };

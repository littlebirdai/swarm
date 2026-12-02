export type EntryKind = "event" | "schedule" | "webhook" | "action";

export const ENTRY_KINDS: readonly EntryKind[] = [
  "event",
  "schedule",
  "webhook",
  "action",
];

export const RUNNER_METHODS = [
  "read",
  "write",
  "net.fetch",
  "sessions.send",
  "sessions.start",
] as const;

export type RunnerMethod = (typeof RUNNER_METHODS)[number];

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
  | {
      readonly t: "call";
      readonly id: number;
      readonly method: string;
      readonly args: string;
    }
  | { readonly t: "log"; readonly text: string }
  | { readonly t: "done"; readonly value: string }
  | { readonly t: "error"; readonly message: string }
  | { readonly t: "timeout" }
  | { readonly t: "memory" };

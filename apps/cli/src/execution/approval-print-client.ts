import { readFile } from "node:fs/promises";
import type { LocalAgentClientId } from "@codecast/agent-clients/agentClients";
import type {
  ChildLauncher,
  ChildResult,
  RunChildOptions,
} from "../execCommand";
import type { ClaudePrintInput } from "./approval-print";
import type { CodexPrintInput } from "./codex-approval-print";
import {
  postApprovalDaemon,
  registerTerminalApproval,
} from "./approval-terminal-client";

type PrintRequest =
  | { agent: "claude"; input: ClaudePrintInput }
  | { agent: "codex" | "grok"; input: CodexPrintInput };

export type PrintLaunch =
  | { agent: "claude"; input: Omit<ClaudePrintInput, "cwd"> }
  | { agent: "codex" | "grok"; input: Omit<CodexPrintInput, "cwd"> };

export async function printApproved(
  launch: PrintRequest,
  options: {
    timeoutMs?: number;
    receive: (text: string) => void;
  },
) {
  const signal = options.timeoutMs
    ? AbortSignal.timeout(options.timeoutMs)
    : new AbortController().signal;
  try {
    const response = await postApprovalDaemon(
      `${launch.agent}-print`,
      launch.input,
      signal,
    );
    if (!response.body) throw new Error("The daemon returned no print result.");
    const reader = response.body.getReader();
    const decode = new TextDecoder();
    let pending = "";
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        pending += decode.decode(next.value, { stream: true });
        let newline = pending.indexOf("\n");
        while (newline !== -1) {
          const event = JSON.parse(pending.slice(0, newline));
          pending = pending.slice(newline + 1);
          if (typeof event.text === "string") options.receive(event.text);
          else if (typeof event.error === "string")
            throw new Error(event.error);
          else if (typeof event.code === "number") return event.code;
          newline = pending.indexOf("\n");
        }
      }
      throw new Error("The daemon closed the print stream before the result.");
    } finally {
      await reader.cancel().catch(() => {});
    }
  } catch (error) {
    if (signal.aborted) return 124;
    throw error;
  }
}

export async function runPrintThroughDaemon(
  launch: PrintLaunch,
  options: RunChildOptions,
): Promise<ChildResult> {
  const chunks: string[] = [];
  const code = await printApproved(
    launch.agent === "claude"
      ? { agent: "claude", input: { ...launch.input, cwd: options.cwd } }
      : { agent: launch.agent, input: { ...launch.input, cwd: options.cwd } },
    {
      timeoutMs: options.timeoutMs,
      receive(text) {
        options.watchOutput?.(text);
        if (options.capture) {
          chunks.push(text);
          options.onChunk?.(text);
        } else {
          process.stdout.write(text);
        }
      },
    },
  );
  return { code, output: chunks.join("") };
}

export function printApprovedClaude(
  input: ClaudePrintInput,
  options: Parameters<typeof printApproved>[1],
) {
  return printApproved({ agent: "claude", input }, options);
}

export async function runApprovalPrintCommand(
  metadata: string,
  promptFile: string,
) {
  const prompt = await readFile(promptFile, "utf8");
  const { agent, input } = JSON.parse(metadata);
  if (agent !== "claude" && agent !== "codex")
    throw new Error("Unsupported print agent");
  process.exitCode = await printApproved(
    { agent, input: { ...input, prompt, cwd: process.cwd() } },
    { receive: (text) => process.stdout.write(text) },
  );
}

export async function runTerminalPrint(
  agent: LocalAgentClientId,
  binary: string,
  args: string[],
  options: RunChildOptions,
  start: ChildLauncher,
) {
  const approval = await registerTerminalApproval({
    agent,
    cwd: options.cwd,
    providerSession: crypto.randomUUID(),
    unattended: process.env.CODECAST_UNATTENDED === "1",
  });
  try {
    return await start(binary, args, {
      ...options,
      env: { ...process.env, ...approval.env },
    });
  } finally {
    await approval.end();
  }
}

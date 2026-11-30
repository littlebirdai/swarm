import { spawn } from "../proc";
import { assertApprovalLaunchFlags } from "../launchCommand";
import { registerTerminalApproval } from "./approval-terminal-client";

export async function runApprovedForeground(input: {
  agent: "claude" | "codex";
  cwd: string;
  providerSession: string;
  conversationId?: string;
  args: readonly string[];
}) {
  const { agent, cwd, providerSession, conversationId, args } = input;
  assertApprovalLaunchFlags(agent, args, `agent_args.${agent}`);
  const approval = await registerTerminalApproval({
    agent,
    cwd,
    providerSession,
    conversationId,
  });
  try {
    const launchArgs =
      agent === "claude"
        ? [
            "--resume",
            providerSession,
            "--permission-mode",
            "default",
            ...approval.args,
          ]
        : ["resume", providerSession];
    const child = spawn(agent, [...launchArgs, ...args], {
      stdio: "inherit",
      cwd,
      env: { ...process.env, ...approval.env },
    });
    return await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
    });
  } finally {
    await approval.end();
  }
}

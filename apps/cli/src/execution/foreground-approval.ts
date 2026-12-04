import { existsSync } from "node:fs";
import { spawn } from "../proc";
import { assertApprovalLaunchFlags } from "../launchCommand";
import { registerTerminalApproval } from "./approval-terminal-client";

export async function launchApprovedForeground(input: {
  agent: "claude" | "codex";
  providerSession: string;
  extraArgs?: string;
  showArgsHint?: boolean;
  projectPath?: string | null;
  conversationId?: string;
}) {
  const {
    agent,
    providerSession,
    extraArgs,
    showArgsHint,
    projectPath,
    conversationId,
  } = input;
  let cwd = process.cwd();
  if (projectPath && projectPath !== cwd) {
    if (existsSync(projectPath)) {
      cwd = projectPath;
      console.log(`Switching to: ${projectPath}`);
    } else {
      console.log(`Warning: Session path not found: ${projectPath}`);
    }
  }
  if (extraArgs) console.log(`Using ${agent} arguments: ${extraArgs}`);
  else if (showArgsHint)
    console.log(`Set default arguments with swarm config ${agent}_args.`);
  const args = extraArgs?.split(/\s+/).filter(Boolean) ?? [];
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

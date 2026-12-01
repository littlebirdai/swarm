import type { AgentClientId } from "@codecast/agent-clients/agentClients";
import type { SyncService } from "../syncService";
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { shellArg } from "../shellQuote";
import { projectRootOf } from "./approval-project-root";

export function claudeProjectInstructions(cwd: string): string {
  const root = projectRootOf(cwd);
  const local = realpathSync.native(resolve(cwd));
  const dirs = [local];
  if (root) {
    while (dirs[0] !== root) {
      const parent = dirname(dirs[0]!);
      if (parent === dirs[0]) break;
      dirs.unshift(parent);
    }
  }
  const paths = [
    join(homedir(), ".claude", "CLAUDE.md"),
    ...dirs.flatMap((dir) => [
      join(dir, "CLAUDE.md"),
      join(dir, ".claude", "CLAUDE.md"),
    ]),
    join(local, "CLAUDE.local.md"),
  ];
  const seen = new Set<string>();
  const texts: string[] = [];
  for (const path of paths) {
    try {
      const canonical = realpathSync.native(path);
      if (seen.has(canonical)) continue;
      seen.add(canonical);
      texts.push(`# ${path}\n${readFileSync(canonical, "utf8")}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return texts.join("\n\n");
}

type HookGroup = { matcher?: string; hooks: readonly object[] };
type ClaudeSettings = {
  hooks?: Record<string, readonly HookGroup[]>;
  statusLine?: object;
};

export function claudeApprovalSettings(
  existing: ClaudeSettings,
  preCheckCommand: string,
) {
  return {
    ...existing,
    hooks: {
      ...existing.hooks,
      PreToolUse: [
        ...(existing.hooks?.PreToolUse ?? []),
        {
          matcher: "*",
          hooks: [{ type: "command", command: preCheckCommand, timeout: 60 }],
        },
      ],
    },
  };
}

export function claudeTerminalApprovalSettings(
  existing: ClaudeSettings,
  hook: {
    preCheck: string;
    permission: string;
    elicitation: string;
    refused: string;
    end: string;
  },
) {
  const codecast = claudeApprovalSettings(existing, hook.preCheck);
  const installed = (name: string) =>
    shellArg(join(homedir(), ".claude", "hooks", name));
  const status = {
    hooks: [
      {
        type: "command",
        command: installed("codecast-status.sh"),
        timeout: 30,
      },
    ],
  };
  const hooks: Record<string, readonly HookGroup[]> = { ...codecast.hooks };
  for (const event of [
    "SessionStart",
    "UserPromptSubmit",
    "Stop",
    "Notification",
    "PreCompact",
    "PostCompact",
    "SessionEnd",
  ]) {
    hooks[event] = [...(hooks[event] ?? []), status];
  }
  const group = (command: string, timeout: number): HookGroup => ({
    matcher: "*",
    hooks: [{ type: "command", command, timeout }],
  });
  hooks.PermissionRequest = [status, group(hook.permission, 86_400)];
  hooks.Elicitation = [group(hook.elicitation, 86_400)];
  hooks.PermissionDenied = [group(hook.refused, 60)];
  hooks.SessionEnd = [...hooks.SessionEnd!, group(hook.end, 60)];
  return {
    ...codecast,
    hooks,
    statusLine: {
      type: "command",
      command: installed("codecast-statusline.sh"),
    },
  };
}

export async function prepareTerminalApproval(
  sync: SyncService,
  input: {
    agent: AgentClientId;
    cwd: string;
    providerSession: string;
    conversationId?: string;
    parentConversationId?: string;
    unattended: boolean;
    toolFence?: string[];
  },
) {
  const { agent, cwd, providerSession, parentConversationId, unattended } =
    input;
  if (agent === "codecast")
    throw new Error("Hosted sessions do not launch on a device");
  const { registerUnfencedApproval } =
    await import("./approval-decision-client.js");
  const structured = agent === "claude";
  const instructions = structured ? claudeProjectInstructions(cwd) : "";
  const run = await registerUnfencedApproval(sync, {
    agent,
    cwd,
    session_id: providerSession,
    conversation_id: input.conversationId,
    parent_conversation_id: parentConversationId,
    unattended,
    tool_fence: input.toolFence,
    channel: structured ? "structured" : "none",
    launch: structured ? {} : { rule: "l4" },
    fork: false,
  });
  const conversationId = run.conversation_id;
  const identity = {
    CODECAST_CONVERSATION_ID: conversationId,
    CODECAST_RUN_ID: run.run_id,
  };
  const approvalEnv = Object.entries(identity)
    .map(([key, value]) => ` ${key}=${shellArg(value)}`)
    .join("");
  if (!structured)
    return {
      conversationId,
      end: run.end,
      hook: undefined,
      args: [],
      env: identity,
      approvalEnv,
      approvalFlags: "",
    };
  const { serveUnfencedClaudeHook } = await import("./approval-hook-server.js");
  const hook = await serveUnfencedClaudeHook(
    run,
    { cwd },
    providerSession,
  ).catch(async (error) => {
    await run.end();
    throw error;
  });
  const env = {
    ...identity,
    CODECAST_APPROVAL_HOOK_URL: hook.url,
  };
  const args = [
    "--setting-sources",
    "",
    "--settings",
    JSON.stringify(claudeTerminalApprovalSettings({}, hook)),
    "--append-system-prompt",
    instructions,
  ];
  const approvalFlags = args.map(shellArg).join(" ");
  return {
    conversationId,
    end: run.end,
    hook,
    env,
    args,
    approvalEnv,
    approvalFlags,
  };
}

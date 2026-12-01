import { spawn, execSync } from "./proc.js";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { ConvexHttpClient } from "convex/browser";
import { hasTmux, tmuxExecSync } from "./tmux.js";
import { routeTmuxArgs } from "./tmuxRoute.js";
import { clientAcceptsBracketedPaste, pasteTextIntoPane } from "./tmuxPaste.js";
import type { Config } from "./config/types.js";
import { readAuthConfig } from "./config/readAuthConfig.js";
import {
  resolveClaudeInstall,
  stableClaudeBinary,
} from "./stableClaudeBinary.js";
import { defaultConfigDir } from "./config/configDir.js";
import { assertApprovalLaunchFlags } from "./launchCommand.js";
import { registerTerminalApproval } from "./execution/approval-terminal-client.js";
import { shellArg } from "./shellQuote.js";

const CONFIG_DIR = defaultConfigDir();
const INBOX_DIR = path.join(CONFIG_DIR, "inbox");
const CONVEX_URL = process.env.CONVEX_URL || "https://convex.codecast.sh";

// `Config` (the ~/.codecast/config.json shape) is unified in ./config/types.ts —
// the faithful union of every field the daemon, the CLI, and this wrapper read/write
// into the same file. Imported above. This wrapper only reads the auth fields.

function readConfig(): Config | null {
  try {
    return readAuthConfig(CONFIG_DIR, {
      onUnreadable: () =>
        log(
          `auth token unreadable on this machine — run 'cast auth' to re-encrypt`,
        ),
    });
  } catch {
    return null;
  }
}

function ensureInboxDir(): void {
  if (!fs.existsSync(INBOX_DIR)) {
    fs.mkdirSync(INBOX_DIR, { recursive: true, mode: 0o700 });
  }
}

const LOG_FILE = "/tmp/codecast-claude.log";

function log(message: string): void {
  const timestamp = new Date().toISOString();
  const line = `[codecast-claude ${timestamp}] ${message}\n`;
  fs.appendFileSync(LOG_FILE, line);
}

function getTtyPath(): string | null {
  try {
    const tty = execSync("tty", {
      encoding: "utf-8",
      stdio: ["inherit", "pipe", "pipe"],
    }).trim();
    if (tty && tty !== "not a tty" && fs.existsSync(tty)) {
      return tty;
    }
  } catch {
    // Fall through to alternative methods
  }

  if (process.stdin.isTTY) {
    try {
      const psOutput = execSync(`ps -p ${process.pid} -o tty=`, {
        encoding: "utf-8",
      }).trim();
      if (psOutput && psOutput !== "?" && psOutput !== "??") {
        const ttyPath = psOutput.startsWith("/dev/")
          ? psOutput
          : `/dev/${psOutput}`;
        if (fs.existsSync(ttyPath)) {
          return ttyPath;
        }
      }
    } catch {
      // Ignore
    }
  }

  return null;
}

function getTmuxPane(): string | null {
  const tmuxPane = process.env.TMUX_PANE;
  if (tmuxPane) {
    return tmuxPane;
  }
  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pasteClaudeMessage(
  target: string,
  content: string,
): Promise<void> {
  await pasteTextIntoPane(
    async (args) => tmuxExecSync(args),
    target,
    content,
    clientAcceptsBracketedPaste("claude"),
  );
}

export type InjectionAction =
  | { op: "key"; key: string }
  | { op: "paste"; text: string }
  | { op: "sleep"; ms: number };

export function planInjection(content: string): InjectionAction[] {
  return [
    { op: "key", key: "Escape" },
    { op: "sleep", ms: 100 },
    { op: "key", key: "C-u" },
    { op: "sleep", ms: 100 },
    { op: "paste", text: content },
    { op: "sleep", ms: 150 },
    { op: "key", key: "Enter" },
  ];
}

async function injectIntoPane(target: string, content: string) {
  for (const action of planInjection(content)) {
    if (action.op === "key")
      tmuxExecSync(["send-keys", "-t", target, action.key]);
    else if (action.op === "paste")
      await pasteClaudeMessage(target, action.text);
    else await sleep(action.ms);
  }
}

export async function runClaudeWrapper(args: string[]): Promise<void> {
  const config = readConfig();
  if (!config?.auth_token) {
    console.error("Error: Not authenticated. Run 'cast auth' first.");
    process.exit(1);
  }

  ensureInboxDir();

  const claudePath = findClaudeBinary();
  if (!claudePath) {
    console.error("Error: Could not find 'claude' binary in PATH");
    process.exit(1);
  }

  log(`Starting managed Claude session`);
  log(`Claude binary: ${claudePath}`);
  log(`Args: ${args.join(" ")}`);

  assertApprovalLaunchFlags("claude", args, "cast claude arguments");
  const sessionArg = extractSessionIdFromArgs(args);
  const sessionId = sessionArg ?? crypto.randomUUID();
  log(`Session ID: ${sessionId}`);

  const convexUrl = config.convex_url || CONVEX_URL;
  const client = new ConvexHttpClient(convexUrl);
  const approval = await registerTerminalApproval({
    agent: "claude",
    cwd: process.cwd(),
    providerSession: sessionId,
  });
  const closeApproval = async () => {
    await approval.end().catch((error: unknown) => {
      log(`Failed to end approval run: ${String(error)}`);
    });
  };
  const trailingArgs = args.indexOf("--");
  const controlledArgs = [
    ...(!sessionArg ? ["--session-id", sessionId] : []),
    "--permission-mode",
    "default",
    ...approval.args,
  ];
  if (trailingArgs === -1) args = [...args, ...controlledArgs];
  else
    args = [
      ...args.slice(0, trailingArgs),
      ...controlledArgs,
      ...args.slice(trailingArgs),
    ];
  const sessionEnv = {
    CODECAST_MANAGED_SESSION: sessionId,
    CODECAST_SESSION_ID: sessionId,
    ...approval.env,
  };

  let tmuxSessionName: string | undefined;
  if (process.env.TMUX) {
    try {
      tmuxSessionName = tmuxExecSync(
        ["display-message", "-p", "#{session_name}"],
        { timeout: 2000, encoding: "utf-8" },
      ).trim();
    } catch {}
  }

  try {
    await client.mutation("managedSessions:registerManagedSession" as any, {
      session_id: sessionId,
      pid: process.pid,
      tmux_session: tmuxSessionName,
      api_token: config.auth_token,
    });
    log(
      `Registered managed session${tmuxSessionName ? ` (tmux: ${tmuxSessionName})` : ""}`,
    );
  } catch (err) {
    log(`Warning: Failed to register managed session: ${err}`);
  }

  const ttyPath = getTtyPath();
  log(`TTY path: ${ttyPath || "none"}`);

  // Check if we're already in tmux
  const existingTmuxPane = getTmuxPane();
  tmuxSessionName = undefined;

  // If not in tmux, create a tmux session for reliable message injection
  if (!existingTmuxPane && process.stdin.isTTY && hasTmux()) {
    tmuxSessionName = `codecast-${sessionId.slice(0, 8)}`;
    log(`Not in tmux, creating session: ${tmuxSessionName}`);

    try {
      tmuxExecSync([
        "new-session",
        "-d",
        "-s",
        tmuxSessionName,
        "-n",
        "claude",
        "-x",
        "200",
        "-y",
        "50",
      ]);
      const envVars = Object.entries(sessionEnv)
        .map(([name, value]) => `${name}=${shellArg(value)}`)
        .join(" ");
      const launchLine = `${envVars} ${shellArg(claudePath)} ${args.map((a) => `'${a.replace(/'/g, "'\\''")}'`).join(" ")}`;
      tmuxExecSync(["send-keys", "-t", tmuxSessionName, launchLine, "Enter"]);
      log(`Created tmux session and started Claude`);

      // Attach to the tmux session
      const attach = spawn(
        "tmux",
        routeTmuxArgs(["attach-session", "-t", tmuxSessionName])[0],
        {
          stdio: "inherit",
        },
      );

      attach.on("exit", async (code) => {
        log(`Tmux attach exited with code ${code}`);
        // Clean up tmux session
        try {
          tmuxExecSync(["kill-session", "-t", tmuxSessionName!]);
        } catch {}
        await closeApproval();
        process.exit(code ?? 0);
      });

      // Set up message polling with tmux injection
      const pollForMessages = async () => {
        try {
          const messages = await client.query(
            "managedSessions:getPendingMessagesForSession" as any,
            {
              session_id: sessionId,
              api_token: config.auth_token,
            },
          );

          for (const msg of messages as any[]) {
            log(`Delivering message: ${msg.content.slice(0, 50)}...`);
            try {
              await injectIntoPane(tmuxSessionName!, msg.content);
              log(`Injected via tmux paste to session ${tmuxSessionName}`);
              await client.mutation(
                "managedSessions:markMessageDelivered" as any,
                {
                  message_id: msg._id,
                  api_token: config.auth_token,
                },
              );
              log(`Message delivered and marked`);
            } catch (err) {
              log(`Failed to inject: ${err}`);
            }
          }
        } catch {}
      };

      let activeSessionId = sessionId;

      const sendHeartbeat = async () => {
        try {
          await client.mutation("managedSessions:heartbeat" as any, {
            session_id: activeSessionId,
            api_token: config.auth_token,
          });
        } catch {}
      };

      setInterval(pollForMessages, 2000);
      setInterval(sendHeartbeat, 30000);

      // Watch for conversation ID and discover real session ID
      const claudeDir = path.join(os.homedir(), ".claude", "projects");
      if (fs.existsSync(claudeDir)) {
        let conversationId: string | null = null;
        let realSessionDiscovered = false;
        const watcher = fs.watch(
          claudeDir,
          { recursive: true },
          async (_eventType, filename) => {
            if (!filename || !filename.endsWith(".jsonl") || conversationId)
              return;
            const match = filename.match(/([0-9a-f-]{36})\.jsonl$/);
            if (match) {
              const claudeSessionId = match[1];
              log(`Session file detected: ${claudeSessionId}`);

              // Rename tmux session to use real session ID
              if (
                !realSessionDiscovered &&
                claudeSessionId !== sessionId &&
                tmuxSessionName
              ) {
                realSessionDiscovered = true;
                const newTmuxName = `codecast-${claudeSessionId.slice(0, 8)}`;
                try {
                  tmuxExecSync([
                    "rename-session",
                    "-t",
                    tmuxSessionName!,
                    newTmuxName,
                  ]);
                  log(
                    `Renamed tmux session ${tmuxSessionName} -> ${newTmuxName}`,
                  );
                  tmuxSessionName = newTmuxName;
                } catch (err) {
                  log(`Failed to rename tmux session: ${err}`);
                }

                // Re-register managed session with real ID
                try {
                  await client.mutation(
                    "managedSessions:updateManagedSessionId" as any,
                    {
                      old_session_id: sessionId,
                      new_session_id: claudeSessionId,
                      api_token: config.auth_token,
                    },
                  );
                  activeSessionId = claudeSessionId;
                  log(
                    `Updated managed session ID: ${sessionId.slice(0, 8)} -> ${claudeSessionId.slice(0, 8)}`,
                  );
                } catch (err) {
                  log(`Failed to update managed session ID: ${err}`);
                }
              }

              setTimeout(async () => {
                try {
                  const result = await client.query(
                    "managedSessions:getConversationBySessionId" as any,
                    {
                      claude_session_id: claudeSessionId,
                      api_token: config.auth_token,
                    },
                  );
                  if (result?.conversation_id && !conversationId) {
                    conversationId = result.conversation_id;
                    log(`Found conversation: ${conversationId}`);
                    const activeSessionId = realSessionDiscovered
                      ? claudeSessionId
                      : sessionId;
                    await client.mutation(
                      "managedSessions:updateSessionConversation" as any,
                      {
                        session_id: activeSessionId,
                        conversation_id: conversationId,
                        api_token: config.auth_token,
                      },
                    );
                    log(`Linked managed session to conversation`);
                  }
                } catch {}
              }, 2000);
            }
          },
        );
        attach.on("exit", () => watcher.close());
      }

      return; // Early return - tmux handles everything
    } catch (err) {
      await closeApproval();
      throw new Error(`Failed to create tmux session: ${err}`, { cause: err });
    }
  }

  const claude = spawn(claudePath, args, {
    stdio: "inherit",
    env: {
      ...process.env,
      ...sessionEnv,
    },
  });

  let conversationId: string | null = null;
  let pollInterval: NodeJS.Timeout | null = null;
  let heartbeatInterval: NodeJS.Timeout | null = null;

  const tmuxPane = getTmuxPane();
  log(`Tmux pane: ${tmuxPane || "none"}`);

  const injectMessage = async (content: string): Promise<boolean> => {
    if (tmuxPane) {
      try {
        await injectIntoPane(tmuxPane, content);
        log(`Injected via tmux paste to pane ${tmuxPane}`);
        return true;
      } catch (err) {
        log(`Failed to inject via tmux: ${err}`);
        return false;
      }
    }

    if (!ttyPath) {
      log("No TTY path or tmux pane available for injection");
      return false;
    }

    try {
      const fd = fs.openSync(ttyPath, "w");
      fs.writeSync(fd, content + "\n");
      fs.closeSync(fd);
      log("Injected via TTY file write");
      return true;
    } catch (err) {
      log(`Failed to inject message: ${err}`);
      return false;
    }
  };

  const pollForMessages = async () => {
    try {
      const messages = await client.query(
        "managedSessions:getPendingMessagesForSession" as any,
        {
          session_id: sessionId,
          api_token: config.auth_token,
        },
      );

      for (const msg of messages as any[]) {
        log(`Delivering message: ${msg.content.slice(0, 50)}...`);

        if (await injectMessage(msg.content)) {
          await client.mutation("managedSessions:markMessageDelivered" as any, {
            message_id: msg._id,
            api_token: config.auth_token,
          });
          log(`Message delivered and marked`);
        }
      }
    } catch {
      // Ignore errors during polling
    }
  };

  let activeSessionId = sessionId;

  const sendHeartbeat = async () => {
    try {
      await client.mutation("managedSessions:heartbeat" as any, {
        session_id: activeSessionId,
        api_token: config.auth_token,
      });
    } catch {
      // Ignore heartbeat errors
    }
  };

  pollInterval = setInterval(pollForMessages, 2000);
  heartbeatInterval = setInterval(sendHeartbeat, 30000);

  const updateSessionIdIfNeeded = async (claudeSessionId: string) => {
    if (claudeSessionId === sessionId || activeSessionId !== sessionId) return;
    try {
      await client.mutation("managedSessions:updateManagedSessionId" as any, {
        old_session_id: sessionId,
        new_session_id: claudeSessionId,
        api_token: config.auth_token,
      });
      activeSessionId = claudeSessionId;
      log(
        `Updated managed session ID: ${sessionId.slice(0, 8)} -> ${claudeSessionId.slice(0, 8)}`,
      );
    } catch (err) {
      log(`Failed to update managed session ID: ${err}`);
    }
  };

  const linkConversation = async (claudeSessionId: string) => {
    if (conversationId) return;

    await updateSessionIdIfNeeded(claudeSessionId);

    try {
      const result = await client.query(
        "managedSessions:getConversationBySessionId" as any,
        {
          claude_session_id: claudeSessionId,
          api_token: config.auth_token,
        },
      );

      if (result?.conversation_id) {
        conversationId = result.conversation_id;
        log(`Found conversation: ${conversationId}`);

        await client.mutation(
          "managedSessions:updateSessionConversation" as any,
          {
            session_id: activeSessionId,
            conversation_id: conversationId,
            api_token: config.auth_token,
          },
        );
        log(`Linked managed session to conversation`);
      }
    } catch (err) {
      log(`Failed to link conversation: ${err}`);
    }
  };

  const watchForConversationId = () => {
    const claudeDir = path.join(os.homedir(), ".claude", "projects");
    if (!fs.existsSync(claudeDir)) return;

    const watcher = fs.watch(
      claudeDir,
      { recursive: true },
      async (_eventType, filename) => {
        if (!filename || !filename.endsWith(".jsonl") || conversationId) return;

        const match = filename.match(/([0-9a-f-]{36})\.jsonl$/);
        if (match) {
          const claudeSessionId = match[1];
          log(`Session file detected: ${claudeSessionId}`);

          setTimeout(() => linkConversation(claudeSessionId), 2000);
        }
      },
    );

    claude.on("exit", () => watcher.close());
  };

  watchForConversationId();

  process.on("SIGINT", () => {
    log("Received SIGINT, forwarding to Claude");
    claude.kill("SIGINT");
  });

  process.on("SIGTERM", () => {
    log("Received SIGTERM, forwarding to Claude");
    claude.kill("SIGTERM");
  });

  claude.on("exit", async (code, signal) => {
    log(`Claude exited with code ${code}, signal ${signal}`);

    if (pollInterval) clearInterval(pollInterval);
    if (heartbeatInterval) clearInterval(heartbeatInterval);

    try {
      await client.mutation("managedSessions:unregisterManagedSession" as any, {
        session_id: activeSessionId,
        api_token: config.auth_token,
      });
      log(`Unregistered managed session`);
    } catch (err) {
      log(`Warning: Failed to unregister session: ${err}`);
    }

    await closeApproval();
    process.exit(code ?? 0);
  });

  claude.on("error", async (err) => {
    console.error(`Failed to start Claude: ${err.message}`);
    await closeApproval();
    process.exit(1);
  });
}

/** Same binary the daemon launches: the fixed-path copy on macOS, else the install. */
function findClaudeBinary(): string | null {
  return stableClaudeBinary({ warn: (m) => log(m) }) ?? resolveClaudeInstall();
}

function extractSessionIdFromArgs(args: string[]): string | undefined {
  let sessionId: string | undefined;
  for (const [index, arg] of args.entries()) {
    if (arg === "--") break;
    const [name, value] = arg.split("=", 2);
    if (
      name === "--print" ||
      name === "-p" ||
      name === "--continue" ||
      name === "-c" ||
      name === "--fork-session"
    )
      throw new Error(
        `${name} requires a managed launch through cast exec or cast resume.`,
      );
    if (name === "--resume" || name === "-r" || name === "--session-id") {
      const id = value ?? args[index + 1];
      if (!id || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))
        throw new Error(`${name} requires a Claude session UUID.`);
      if (sessionId !== undefined)
        throw new Error("Set the Claude session UUID once.");
      sessionId = id;
    }
  }
  return sessionId;
}

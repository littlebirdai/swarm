import { expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { shellArg } from "../shellQuote";
import { anthropicStream } from "../test-helpers/native-claude-stream";

import { claudeBinaries } from "../test-helpers/native-claude-binaries";
const tmux = Bun.which("tmux");

for (const [source, claude] of Object.entries(claudeBinaries))
  for (const mode of ["write", "notify", "elicitation"] as const)
    test.skipIf(!claude || !tmux)(
      mode === "notify"
        ? `E2 native Claude ${source} TUI emits the Notification hook on a pending permission`
        : mode === "elicitation"
          ? `E2 native Claude ${source} TUI applies its settings Elicitation hook`
          : `E2 native Claude ${source} TUI runs permission and status hooks, then compaction hooks`,
      async () => {
        const root = realpathSync(mkdtempSync("/tmp/claude-approval-tui-"));
        const socket = join(root, "sock");
        const home = join(root, "home");
        const cwd = join(root, "project");
        const config = join(home, ".claude");
        const hooksPath = join(root, "hooks");
        const statusPath = join(root, "status-line");
        const markerPath = join(cwd, "approval-marker");
        mkdirSync(config, { recursive: true });
        mkdirSync(cwd);
        const state = JSON.stringify({
          hasCompletedOnboarding: true,
          theme: "dark",
          projects: {
            [cwd]: {
              hasTrustDialogAccepted: true,
              hasCompletedProjectOnboarding: true,
            },
          },
        });
        writeFileSync(join(home, ".claude.json"), state);
        writeFileSync(join(config, ".claude.json"), state);
        const events = [
          "SessionStart",
          "UserPromptSubmit",
          "PreToolUse",
          "PermissionRequest",
          "PostToolUse",
          "Stop",
          "PreCompact",
          "PostCompact",
          "Notification",
          "Elicitation",
          "ElicitationResult",
          "SessionEnd",
        ];
        const approval = JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PermissionRequest",
            decision: { behavior: "allow" },
          },
        });
        const elicitation = JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "Elicitation",
            action: "accept",
            content: { color: "Blue" },
          },
        });
        const settings = JSON.stringify({
          statusLine: {
            type: "command",
            command: `touch ${shellArg(statusPath)}; printf 'APPROVAL_STATUS_FIXTURE'`,
          },
          hooks: Object.fromEntries(
            events.map((event) => [
              event,
              [
                {
                  hooks: [
                    {
                      type: "command",
                      command: `printf '%s\\n' '${event}' >> ${shellArg(hooksPath)}${
                        event === "PermissionRequest" && mode !== "notify"
                          ? `; printf '%s' '${approval}'`
                          : event === "Elicitation" && mode === "elicitation"
                            ? `; printf '%s' '${elicitation}'`
                            : ""
                      }`,
                    },
                  ],
                },
              ],
            ]),
          ),
        });
        let sequence = 0;
        let acceptedColor = false;
        const model = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch(request) {
            if (!new URL(request.url).pathname.endsWith("/messages"))
              return Response.json({});
            const body = await request.text();
            acceptedColor ||= body.includes("Fixture accept: Blue");
            return anthropicStream(
              ++sequence === 1
                ? mode === "elicitation"
                  ? { name: "mcp__fixture__choose", input: {} }
                  : {
                      name: "Bash",
                      input: { command: "touch approval-marker" },
                    }
                : undefined,
            );
          },
        });
        const env = {
          PATH: process.env.PATH,
          HOME: home,
          TERM: "xterm-256color",
          CLAUDE_CONFIG_DIR: config,
          ANTHROPIC_BASE_URL: String(model.url),
          ANTHROPIC_AUTH_TOKEN: "offline-fixture",
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        };
        const run = (args: string[]) =>
          Bun.spawnSync([tmux!, "-S", socket, "-f", "/dev/null", ...args], {
            env,
          });
        const tmuxCall = (...args: string[]) => {
          const result = run(args);
          if (result.exitCode)
            throw new Error(
              `tmux ${args[0]}: ${result.stderr.toString().trim()}`,
            );
          return result.stdout.toString();
        };
        const pane = () => tmuxCall("capture-pane", "-p", "-t", "approval");
        const hooks = () =>
          existsSync(hooksPath)
            ? readFileSync(hooksPath, "utf8").trim().split("\n")
            : [];
        const wait = async (label: string, ready: () => boolean) => {
          const deadline = Date.now() + 9_000;
          while (!ready()) {
            if (Date.now() > deadline)
              throw new Error(
                `${label}; hooks=[${hooks().join(", ")}]; pane=${pane().trim().slice(-700)}`,
              );
            await Bun.sleep(80);
          }
        };
        const type = (text: string) => {
          tmuxCall("send-keys", "-t", "approval", "-l", text);
          tmuxCall("send-keys", "-t", "approval", "Enter");
        };
        try {
          const command = [
            claude!,
            "--permission-mode=default",
            "--setting-sources",
            "",
            "--settings",
            settings,
            ...(mode === "elicitation"
              ? [
                  "--strict-mcp-config",
                  "--mcp-config",
                  JSON.stringify({
                    mcpServers: {
                      fixture: {
                        type: "stdio",
                        command: process.execPath,
                        args: [
                          join(
                            import.meta.dir,
                            "../test-helpers/native-elicitation-fixture.ts",
                          ),
                        ],
                      },
                    },
                  }),
                ]
              : []),
          ]
            .map(shellArg)
            .join(" ");
          tmuxCall(
            "new-session",
            "-d",
            "-s",
            "approval",
            "-x",
            "120",
            "-y",
            "40",
            "-c",
            cwd,
            command,
          );
          await wait(
            "Claude did not start",
            () => hooks().includes("SessionStart") && /[❯›]/.test(pane()),
          );
          type("Run the approval fixture");
          if (mode === "elicitation") {
            await wait(
              "Claude did not apply the settings Elicitation decision",
              () => acceptedColor && hooks().includes("Elicitation"),
            );
            expect(hooks()).toContain("Elicitation");
            return;
          }
          if (mode === "notify") {
            await wait(
              "Claude did not reach the permission prompt",
              () =>
                hooks().includes("PermissionRequest") &&
                /proceed|allow|approve/i.test(pane()),
            );
            await wait(
              "Claude did not emit Notification while permission waited",
              () => hooks().includes("Notification"),
            );
            tmuxCall("send-keys", "-t", "approval", "Escape");
            expect(existsSync(markerPath)).toBe(false);
            return;
          }
          await wait(
            "Claude did not finish the approved write",
            () => hooks().includes("Stop") && existsSync(markerPath),
          );
          expect(hooks()).toEqual(
            expect.arrayContaining([
              "UserPromptSubmit",
              "PreToolUse",
              "PermissionRequest",
              "PostToolUse",
            ]),
          );
          await wait(
            "Claude did not render the settings status line",
            () =>
              existsSync(statusPath) &&
              pane().includes("APPROVAL_STATUS_FIXTURE"),
          );
          type("/compact");
          await wait("Claude did not complete compaction", () =>
            hooks().includes("PostCompact"),
          );
          expect(hooks()).toContain("PreCompact");
          type("/exit");
          await wait("Claude did not finish the session", () =>
            hooks().includes("SessionEnd"),
          );
        } finally {
          run(["kill-server"]);
          model.stop(true);
          rmSync(root, { recursive: true, force: true });
        }
      },
      45_000,
    );

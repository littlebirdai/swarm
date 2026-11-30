import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { sdkQueryOptions } from "../claudeSdk/options";
import { writeIdentity } from "../loopbackIdentity";
import { claudeBinaries } from "../test-helpers/native-claude-binaries";
import { anthropicStream } from "../test-helpers/native-claude-stream";

for (const [source, binary] of Object.entries(claudeBinaries))
  for (const mcp of [false, true])
    test.skipIf(!binary)(
      `E2 native Claude SDK ${source} runs production pre-tool hooks and ${mcp ? "MCP elicitation" : "a typed prompt"}`,
      async () => {
        const root = mkdtempSync(join(tmpdir(), "native-claude-sdk-approval-"));
        const home = join(root, "home");
        const cwd = join(root, "project");
        const config = join(root, "codecast");
        mkdirSync(home);
        mkdirSync(cwd);
        mkdirSync(config);
        writeFileSync(join(cwd, "CLAUDE.md"), "SDK fixture instructions");
        const original = process.env.CODECAST_DIR;
        const observedHooks: string[] = [];
        const daemon = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch(request) {
            if (new URL(request.url).pathname !== "/approval/sdk-hook")
              return new Response(null, { status: 404 });
            const hook = (await request.json()) as {
              hook_event_name: string;
              key: string;
            };
            if (hook.key !== "fixture-key")
              return new Response(null, { status: 401 });
            observedHooks.push(hook.hook_event_name);
            return Response.json(
              hook.hook_event_name === "PreToolUse"
                ? {
                    hookSpecificOutput: {
                      hookEventName: "PreToolUse",
                      permissionDecision: "ask",
                    },
                  }
                : hook.hook_event_name === "Elicitation"
                  ? {
                      hookSpecificOutput: {
                        hookEventName: "Elicitation",
                        action: "accept",
                        content: { color: "Blue" },
                      },
                    }
                  : {},
            );
          },
        });
        const questions = [
          {
            question: "Choose color?",
            header: "Color",
            multiSelect: false,
            options: [
              { label: "Blue", description: "Ocean" },
              { label: "Orange", description: "Fruit" },
            ],
          },
        ];
        let calls = 0;
        let instructions = false;
        let answerReachedModel = false;
        const model = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch(request) {
            if (!new URL(request.url).pathname.endsWith("/messages"))
              return Response.json({});
            const payload = JSON.stringify(await request.json());
            instructions ||= payload.includes("SDK fixture instructions");
            answerReachedModel ||=
              payload.includes(
                mcp
                  ? "Fixture accept: Blue"
                  : "Your questions have been answered",
              ) && payload.includes("Blue");
            return anthropicStream(
              ++calls === 1
                ? mcp
                  ? { name: "mcp__fixture__choose", input: {} }
                  : { name: "AskUserQuestion", input: { questions } }
                : undefined,
            );
          },
        });
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 12_000);
        try {
          process.env.CODECAST_DIR = config;
          writeIdentity(config, {
            port: daemon.port!,
            token: "native-fixture",
            created_at: Date.now(),
          });
          const sdkOptions = sdkQueryOptions(
            {
              conversationId: null,
              sessionId: crypto.randomUUID(),
              resume: false,
              cwd,
              executable: binary!,
              args: ["--permission-mode", "default"],
              env: { CODECAST_APPROVAL_SDK_KEY: "fixture-key" },
            },
            {
              HOME: home,
              PATH: process.env.PATH,
              CLAUDE_CONFIG_DIR: join(home, ".claude"),
              ANTHROPIC_BASE_URL: String(model.url),
              ANTHROPIC_AUTH_TOKEN: "offline-fixture",
              CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            },
          );
          const observedTools: string[] = [];
          const transport = query({
            prompt: (async function* () {
              yield {
                type: "user",
                session_id: "",
                parent_tool_use_id: null,
                message: {
                  role: "user",
                  content: "Run the local approval SDK fixture",
                },
              } satisfies SDKUserMessage;
            })(),
            options: {
              ...sdkOptions,
              ...(mcp && {
                mcpServers: {
                  fixture: {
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
              abortController: controller,
              canUseTool: async (name, input) => {
                observedTools.push(name);
                if (mcp) return { behavior: "allow", updatedInput: input };
                return {
                  behavior: "allow",
                  updatedInput: {
                    ...input,
                    answers: { "Choose color?": "Blue" },
                  },
                };
              },
            },
          });
          try {
            const result = [];
            for await (const frame of transport) {
              if (frame.type === "result") result.push(frame.subtype);
            }
            expect(result).toEqual(["success"]);
            expect(observedHooks).toContain("PreToolUse");
            expect(observedTools).toEqual([
              mcp ? "mcp__fixture__choose" : "AskUserQuestion",
            ]);
            if (mcp) expect(observedHooks).toContain("Elicitation");
            expect(instructions).toBe(true);
            expect(answerReachedModel).toBe(true);
          } finally {
            transport.close();
          }
        } finally {
          clearTimeout(timer);
          if (original === undefined) delete process.env.CODECAST_DIR;
          else process.env.CODECAST_DIR = original;
          daemon.stop(true);
          model.stop(true);
          rmSync(root, { recursive: true, force: true });
        }
      },
      15_000,
    );

test.each(["--bare", "--allowedTools=Read", "--dangerously-skip-permissions"])(
  "E2 managed Claude SDK refuses forbidden launch flag %s",
  (flag) => {
    expect(() =>
      sdkQueryOptions(
        {
          conversationId: null,
          sessionId: crypto.randomUUID(),
          resume: false,
          cwd: process.cwd(),
          executable: claudeBinaries.path ?? "claude",
          args: [flag],
          env: {},
        },
        {},
      ),
    ).toThrow("is not allowed under the approval policy");
  },
);

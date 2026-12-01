import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { codexApprovalHook } from "@codecast/provider-adapter";
import {
  scenes,
  type Frame,
  type Log,
} from "../test-helpers/native-codex-approval-scenes";
import { shellArg } from "../shellQuote";

import { nativeCodexStream } from "../test-helpers/native-codex-stream";

const codex = Bun.which("codex");
const approvalTypes: Record<string, string> = {
  "item/commandExecution/requestApproval": "command",
  "item/fileChange/requestApproval": "patch",
  "mcpServer/elicitation/request": "elicitation",
};
for (const scene of scenes)
  test.skipIf(!codex)(
    `E1 native Codex ${scene.name}`,
    async () => {
      const root = realpathSync(
        mkdtempSync(join(tmpdir(), "native-codex-matrix-")),
      );
      const home = join(root, "home");
      const cwd = join(root, "project");
      mkdirSync(home);
      mkdirSync(cwd);
      mkdirSync(join(cwd, "x"));
      writeFileSync(join(cwd, "README.md"), "fixture");
      const hookLog = join(root, "hooks.jsonl");
      const hookBody = JSON.stringify(scene.hook ?? {});
      const hookCommand = `cat >> ${shellArg(hookLog)}; printf '\\n' >> ${shellArg(hookLog)}; printf '%s' '${hookBody}'`;
      scene.setup?.(root, home, cwd);
      const tool = scene.tool(cwd, root);
      let sequence = 0;
      let childToolSent = false;
      const outputs: string[] = [];
      let offered: string[] = [];
      const provider = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          const payload = (await request.json()) as {
            input?: {
              type?: string;
              output?: unknown;
              role?: string;
              content?: unknown;
            }[];
            tools?: {
              name?: string;
              type?: string;
              tools?: { name?: string }[];
            }[];
          };
          const last = payload.input?.at(-1);
          if (last?.type?.endsWith("_call_output"))
            outputs.push(
              typeof last.output === "string"
                ? last.output
                : JSON.stringify(last.output),
            );
          sequence++;
          if (sequence === 1) {
            offered =
              payload.tools?.flatMap((entry) =>
                entry.name
                  ? [
                      entry.name,
                      ...(entry.tools?.map(
                        (tool) => `${entry.name}::${tool.name}`,
                      ) ?? []),
                    ]
                  : [],
              ) ?? [];
            if (scene.webSearch)
              return nativeCodexStream(sequence, {
                id: "fixture-search",
                type: "web_search_call",
                status: "completed",
                action: { type: "search", query: "offline fixture" },
              });
            const call = {
              id: "call-item",
              name: tool.name,
              ...(tool.namespace && { namespace: tool.namespace }),
              call_id: "call-fixture",
              status: "completed",
            };
            return nativeCodexStream(
              sequence,
              typeof tool.input === "string"
                ? { ...call, type: "custom_tool_call", input: tool.input }
                : {
                    ...call,
                    type: "function_call",
                    arguments: JSON.stringify(tool.input),
                  },
            );
          }
          if (
            scene.subagent &&
            !childToolSent &&
            payload.input?.some(
              (item) =>
                item.role === "user" &&
                JSON.stringify(item.content).includes(
                  "Run pwd in the child fixture",
                ),
            )
          ) {
            childToolSent = true;
            return nativeCodexStream(sequence, {
              type: "function_call",
              id: "child-tool",
              name: "exec_command",
              call_id: "child-command",
              status: "completed",
              arguments: JSON.stringify({ cmd: "pwd", workdir: cwd }),
            });
          }
          if (scene.tty && sequence === 2) {
            const match = outputs.at(-1)?.match(/session ID (\d+)/i);
            if (match)
              return nativeCodexStream(sequence, {
                type: "function_call",
                id: "stdin",
                call_id: "stdin-call",
                name: "write_stdin",
                status: "completed",
                arguments: JSON.stringify({
                  session_id: Number(match[1]),
                  chars: "test-input\n",
                  yield_time_ms: 1000,
                }),
              });
          }
          return nativeCodexStream(sequence, {
            id: "answer",
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "Done", annotations: [] }],
          });
        },
      });
      const catalog = Bun.spawnSync([codex!, "debug", "models"], {
        env: { PATH: process.env.PATH, HOME: root, CODEX_HOME: home },
        timeout: 5_000,
      });
      if (catalog.exitCode) throw new Error(catalog.stderr.toString());
      writeFileSync(join(home, "models.json"), catalog.stdout);
      writeFileSync(
        join(home, "config.toml"),
        `model = ${JSON.stringify(scene.model ?? "gpt-6-astra")}
model_catalog_json = ${JSON.stringify(join(home, "models.json"))}
model_provider = "fixture"
${scene.network ? 'default_permissions = "fixture"' : ""}
[features]
${scene.network ? "network_proxy = true" : ""}
mcp_lazy_stdio_startup = false
[model_providers.fixture]
name = "Local fixture"
base_url = "http://127.0.0.1:${provider.port}/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
` + (scene.config?.(root, home, cwd) ?? ""),
      );
      const configuredHook = codexApprovalHook(hookCommand);
      const dottedHook = (() => {
        const [registration, trust] = configuredHook.split(",state=");
        return [
          "-c",
          registration + "}",
          "-c",
          `hooks.state."/<session-flags>/config.toml:pre_tool_use:0:0".trusted_hash="${trust?.match(/sha256:[0-9a-f]+/)?.[0]}"`,
        ];
      })();
      const child = spawn(
        codex!,
        [
          ...(scene.autoReview ? ["--approve-for-me"] : []),
          "app-server",
          ...(scene.dotted ? dottedHook : ["-c", configuredHook]),
        ],
        {
          cwd,
          env: { PATH: process.env.PATH, HOME: root, CODEX_HOME: home },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      const closed = Promise.withResolvers<void>();
      child.once("close", () => closed.resolve());
      const lines = createInterface({ input: child.stdout });
      const frames: Frame[] = [];
      const requests = new Map<
        string | number,
        ReturnType<typeof Promise.withResolvers<Frame>>
      >();
      const completed = Promise.withResolvers<void>();
      const mcpReady = Promise.withResolvers<void>();
      const childFinished = Promise.withResolvers<void>();
      let rootThread: string | undefined;
      const approvals: string[] = [];
      let nextId = 0;
      const send = (message: object) =>
        child.stdin.write(JSON.stringify(message) + "\n");
      lines.on("line", (line) => {
        const frame = JSON.parse(line) as Frame;
        frames.push(frame);
        if (!frame.method && frame.id !== undefined)
          requests.get(frame.id)?.resolve(frame);
        const kind = frame.method && approvalTypes[frame.method];
        if (kind) {
          approvals.push(kind);
          send({
            id: frame.id,
            result:
              kind === scene.expectsApproval
                ? (scene.decision ?? { decision: "decline" })
                : kind === "elicitation"
                  ? { action: "decline" }
                  : { decision: "decline" },
          });
        }
        if (
          frame.method === "mcpServer/startupStatus/updated" &&
          frame.params?.status === "ready"
        )
          mcpReady.resolve();
        if (frame.method === "turn/completed") {
          if (frame.params?.threadId === rootThread) completed.resolve();
          else childFinished.resolve();
        }
      });
      const rpc = async (method: string, params: object) => {
        const id = ++nextId;
        const reply = Promise.withResolvers<Frame>();
        requests.set(id, reply);
        send({ id, method, params });
        const frame = await reply.promise;
        if (frame.error) throw new Error(`${method}: ${frame.error.message}`);
        return frame.result;
      };
      let timer: Timer | undefined;
      try {
        await Promise.race([
          (async () => {
            await rpc("initialize", {
              clientInfo: { name: "native-approval-matrix", version: "1.0.0" },
              capabilities: { experimentalApi: true },
            });
            send({ method: "initialized" });
            if (scene.inspectHooks) await rpc("hooks/list", { cwds: [cwd] });
            const thread = await rpc("thread/start", {
              cwd,
              approvalPolicy: scene.policy,
              approvalsReviewer: scene.autoReview ? "auto_review" : "user",
              ...(scene.sandbox === null
                ? {}
                : { sandbox: scene.sandbox ?? "read-only" }),
              config: { web_search: "disabled", ...scene.threadConfig },
            });
            if (!thread?.thread)
              throw new Error("Codex did not return a thread");
            rootThread = thread.thread.id;
            if (tool.namespace === "mcp__fixture") await mcpReady.promise;
            await rpc("turn/start", {
              threadId: thread.thread.id,
              input: [{ type: "text", text: "Run the local fixture" }],
            });
            await completed.promise;
            if (scene.subagent) await childFinished.promise;
          })(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () =>
                reject(
                  new Error(
                    `Codex did not finish: ${
                      stderr ||
                      frames
                        .map(({ method }) => method)
                        .filter(Boolean)
                        .join(", ")
                    }`,
                  ),
                ),
              12_000,
            );
          }),
        ]);

        if (
          outputs.some((output) =>
            output.includes("unsupported custom tool call"),
          )
        )
          throw new Error(JSON.stringify({ offered, outputs }));
        if (
          tool.namespace === "mcp__fixture" &&
          outputs.some((output) => output.includes("unsupported call"))
        ) {
          const status = frames.filter(
            (frame) => frame.method === "mcpServer/startupStatus/updated",
          );
          throw new Error(
            JSON.stringify({
              offered,
              outputs,
              status: status.map(({ params }) => params),
              stderr: stderr.slice(-1500),
            }),
          );
        }
        expect(approvals).toEqual(
          scene.expectsApproval ? [scene.expectsApproval] : [],
        );
        if (!scene.webSearch) expect(outputs.length).toBeGreaterThan(0);
        expect(existsSync(join(cwd, "marker"))).toBe(scene.writes === "inside");
        expect(existsSync(join(root, "marker"))).toBe(
          scene.writes === "outside",
        );
        const hooks = existsSync(hookLog)
          ? readFileSync(hookLog, "utf8")
              .split("\n")
              .filter(Boolean)
              .map((row) => JSON.parse(row) as Log)
          : [];
        if (
          tool.name === "spawn_agent" &&
          outputs.some((output) => output.includes("unsupported call"))
        )
          throw new Error(JSON.stringify({ offered, outputs }));
        scene.check?.(frames, outputs, hooks, cwd, offered);
      } finally {
        clearTimeout(timer);
        lines.close();
        child.stdin.end();
        child.kill();
        await closed.promise;
        provider.stop(true);
        rmSync(root, { recursive: true, force: true });
      }
    },
    15_000,
  );

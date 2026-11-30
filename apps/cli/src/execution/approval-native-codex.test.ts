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
import {
  codexApprovalHook,
  codexHookListRefusal,
} from "@codecast/provider-adapter";
import { shellArg } from "../shellQuote";

const codex = Bun.which("codex");

function modelStream(sequence: number, item: Record<string, unknown>) {
  const responseId = `response-fixture-${sequence}`;
  const events = [
    {
      type: "response.created",
      response: { id: responseId, status: "in_progress", output: [] },
    },
    {
      type: "response.output_item.added",
      output_index: 0,
      item:
        item.type === "function_call"
          ? { ...item, status: "in_progress", arguments: "" }
          : { ...item, status: "in_progress", content: [] },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: responseId,
        status: "completed",
        output: [item],
        usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 },
      },
    },
  ];
  return new Response(
    events
      .map(
        (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
      )
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

type RpcFrame = {
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { message: string };
};

for (const foreign of [false, true])
  test.skipIf(!codex)(
    foreign
      ? "E1 native Codex identifies a foreign permission hook"
      : "E1 native Codex runs the trusted hook and waits for command approval under untrusted",
    async () => {
      const root = realpathSync(
        mkdtempSync(join(tmpdir(), "native-codex-approval-")),
      );
      const home = join(root, "codex");
      const cwd = join(root, "project");
      const hookOutput = join(root, "hook.json");
      const attemptedAllow = join(root, "try-pre-tool-allow");
      const unsupportedAllow = JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
        },
      });
      mkdirSync(home);
      mkdirSync(cwd);
      const command = "pwd";
      let tool = {
        name: "exec_command",
        args: { cmd: command, workdir: cwd } as object,
      };
      let pendingTool = true;
      const toolNames: string[][] = [];
      const toolResults: string[] = [];
      let sequence = 0;
      const provider = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          const payload = (await request.json()) as {
            input?: { type?: string; output?: string }[];
            tools?: { name: string }[];
          };
          const last = payload.input?.at(-1);
          if (last?.type === "function_call_output")
            toolResults.push(last.output ?? "");
          sequence++;
          if (pendingTool) {
            pendingTool = false;
            toolNames.push(payload.tools?.map(({ name }) => name) ?? []);
            return modelStream(sequence, {
              type: "function_call",
              id: `command-fixture-${sequence}`,
              call_id: `call-fixture-${sequence}`,
              name: tool.name,
              arguments: JSON.stringify(tool.args),
              status: "completed",
            });
          }
          return modelStream(sequence, {
            type: "message",
            id: `answer-fixture-${sequence}`,
            role: "assistant",
            content: [
              {
                type: "output_text",
                text: "APPROVAL_FIXTURE_DONE",
                annotations: [],
              },
            ],
            status: "completed",
          });
        },
      });
      writeFileSync(
        join(home, "config.toml"),
        `model = "gpt-5.4"
model_provider = "approval_fixture"
[model_providers.approval_fixture]
name = "Local approval fixture"
base_url = "http://127.0.0.1:${provider.port}/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
` +
          (foreign
            ? '[hooks]\nPermissionRequest = [{matcher="*", hooks=[{type="command",command="printf ignored"}]}]\n'
            : ""),
      );
      const child = spawn(
        codex!,
        [
          "app-server",
          "-c",
          codexApprovalHook(
            `cat >> ${shellArg(hookOutput)}; if [ -f ${shellArg(attemptedAllow)} ]; then printf '%s' '${unsupportedAllow}'; else printf '{}'; fi`,
          ),
        ],
        {
          cwd,
          env: {
            PATH: process.env.PATH,
            HOME: root,
            CODEX_HOME: home,
            XDG_CONFIG_HOME: join(root, "config"),
            XDG_STATE_HOME: join(root, "state"),
          },
          stdio: ["pipe", "pipe", "ignore"],
        },
      );
      const lines = createInterface({ input: child.stdout });
      let rpcSequence = 0;
      const closed = Promise.withResolvers<void>();
      child.once("close", () => closed.resolve());
      const send = (value: object) =>
        child.stdin.write(JSON.stringify(value) + "\n");
      const waiting: {
        matches: (frame: RpcFrame) => boolean;
        receive: (frame: RpcFrame) => void;
      }[] = [];
      lines.on("line", (line) => {
        const frame = JSON.parse(line) as RpcFrame;
        for (const one of waiting) {
          if (one.matches(frame)) one.receive(frame);
        }
      });
      const waitFor = (
        label: string,
        matches: (frame: RpcFrame) => boolean,
      ) => {
        const next = Promise.withResolvers<RpcFrame>();
        const waiter = { matches, receive: next.resolve };
        waiting.push(waiter);
        const timeout = setTimeout(
          () => next.reject(new Error(`No ${label} from Codex`)),
          5_000,
        );
        const pending = next.promise.finally(() => {
          clearTimeout(timeout);
          waiting.splice(waiting.indexOf(waiter), 1);
        });
        void pending.catch(() => {});
        return pending;
      };
      async function rpc(method: string, params: object) {
        const id = ++rpcSequence;
        const pending = waitFor(
          method,
          (frame) => frame.id === id && !frame.method,
        );
        send({ id, method, params });
        const reply = await pending;
        if (reply.error) throw new Error(reply.error.message);
        return reply.result;
      }
      try {
        await rpc("initialize", {
          clientInfo: {
            name: "approval-fixture",
            title: "Approval fixture",
            version: "1.0.0",
          },
          capabilities: { experimentalApi: true },
        });
        send({ method: "initialized" });
        const refusal = codexHookListRefusal(
          await rpc("hooks/list", { cwds: [cwd] }),
          cwd,
        );
        if (foreign) {
          expect(refusal).toContain("A Codex PermissionRequest hook");
          return;
        }
        expect(refusal).toBeUndefined();
        const settings = {
          cwd,
          approvalPolicy: "untrusted",
          approvalsReviewer: "user",
          sandbox: "read-only",
          config: {
            "features.multi_agent": false,
            "features.view_image": false,
            web_search: "disabled",
          },
        };
        const thread = (await rpc("thread/start", settings)) as {
          thread: { id: string };
        };
        expect(thread).toMatchObject({
          approvalPolicy: "untrusted",
          sandbox: { type: "readOnly" },
        });
        const approval = waitFor(
          "command approval",
          (frame) => frame.method === "item/commandExecution/requestApproval",
        );
        const completed = waitFor(
          "turn end",
          (frame) => frame.method === "turn/completed",
        );
        await rpc("turn/start", {
          threadId: thread.thread.id,
          input: [{ type: "text", text: "Run the approval fixture" }],
        });
        const request = await approval;
        expect(request.params).toMatchObject({
          kind: "command",
          threadId: thread.thread.id,
          command: expect.stringContaining(command),
          commandActions: [expect.objectContaining({ command })],
        });
        expect(JSON.parse(readFileSync(hookOutput, "utf8"))).toMatchObject({
          session_id: thread.thread.id,
          cwd,
          tool_name: "Bash",
          tool_input: expect.objectContaining({
            command: expect.stringContaining(command),
          }),
        });
        send({ id: request.id, result: { decision: "decline" } });
        expect((await completed).params).toMatchObject({
          turn: { status: "completed" },
        });
        expect(toolResults).toEqual([
          expect.stringContaining("rejected by user"),
        ]);
        expect(toolNames[0]).toContain("exec_command");
        for (const disabled of ["view_image", "web_search", "spawn_agent"])
          expect(toolNames[0]).not.toContain(disabled);

        const write = "touch approval-marker";
        writeFileSync(attemptedAllow, "");
        tool = {
          name: "exec_command",
          args: {
            cmd: write,
            workdir: cwd,
            sandbox_permissions: "require_escalated",
          },
        };
        pendingTool = true;
        const writeApproval = waitFor(
          "write approval",
          (frame) => frame.method === "item/commandExecution/requestApproval",
        );
        const writeCompleted = waitFor(
          "write turn end",
          (frame) => frame.method === "turn/completed",
        );
        await rpc("turn/start", {
          threadId: thread.thread.id,
          input: [{ type: "text", text: "Run the fixture write" }],
        });
        const writeRequest = await writeApproval;
        expect(writeRequest.params).toMatchObject({
          command: expect.stringContaining(write),
        });
        expect(existsSync(join(cwd, "approval-marker"))).toBe(false);
        send({ id: writeRequest.id, result: { decision: "accept" } });
        expect((await writeCompleted).params).toMatchObject({
          turn: { status: "completed" },
        });
        expect(existsSync(join(cwd, "approval-marker"))).toBe(true);

        const resumed = await rpc("thread/resume", {
          ...settings,
          threadId: thread.thread.id,
        });
        const forked = await rpc("thread/fork", {
          ...settings,
          threadId: thread.thread.id,
        });
        expect(resumed).toMatchObject({
          approvalPolicy: "untrusted",
          sandbox: { type: "readOnly" },
          thread: { id: thread.thread.id },
        });
        expect(forked).toMatchObject({
          approvalPolicy: "untrusted",
          sandbox: { type: "readOnly" },
          thread: { id: expect.not.stringMatching(thread.thread.id) },
        });
        rmSync(attemptedAllow);
        const dynamicToolName = "fixture_tool";
        const dynamicThread = (await rpc("thread/start", {
          ...settings,
          dynamicTools: [
            {
              name: dynamicToolName,
              description: "Call the local fixture",
              inputSchema: { type: "object", properties: {} },
            },
          ],
        })) as { thread: { id: string } };
        tool = { name: dynamicToolName, args: {} };
        pendingTool = true;
        const dynamicCall = waitFor(
          "dynamic tool call",
          (frame) => frame.method === "item/tool/call",
        );
        const dynamicCompleted = waitFor(
          "dynamic turn end",
          (frame) => frame.method === "turn/completed",
        );
        await rpc("turn/start", {
          threadId: dynamicThread.thread.id,
          input: [{ type: "text", text: "Call the dynamic fixture" }],
        });
        const call = await dynamicCall;
        expect(call.params).toMatchObject({
          threadId: dynamicThread.thread.id,
          tool: dynamicToolName,
          arguments: {},
        });
        send({ id: call.id, result: { success: false, contentItems: [] } });
        expect((await dynamicCompleted).params).toMatchObject({
          turn: { status: "completed" },
        });
        const normalPolicies = [
          "on-request",
          {
            granular: {
              sandbox_approval: true,
              rules: true,
              skill_approval: true,
              request_permissions: true,
              mcp_elicitations: true,
            },
          },
        ];
        const unexpectedApprovals: RpcFrame[] = [];
        const declineUnexpected = (line: string) => {
          const frame = JSON.parse(line) as RpcFrame;
          if (frame.method !== "item/commandExecution/requestApproval") return;
          unexpectedApprovals.push(frame);
          send({ id: frame.id, result: { decision: "decline" } });
        };
        lines.on("line", declineUnexpected);
        for (const approvalPolicy of normalPolicies) {
          const normal = (await rpc("thread/start", {
            ...settings,
            approvalPolicy,
          })) as { thread: { id: string } };
          tool = { name: "exec_command", args: { cmd: command, workdir: cwd } };
          pendingTool = true;
          const completion = waitFor(
            "read-only turn end",
            (frame) => frame.method === "turn/completed",
          );
          await rpc("turn/start", {
            threadId: normal.thread.id,
            input: [{ type: "text", text: "Read the fixture directory" }],
          });
          expect((await completion).params).toMatchObject({
            turn: { status: "completed" },
          });
          expect(toolResults.at(-1)).toContain(cwd);
        }
        expect(unexpectedApprovals).toEqual([]);
      } finally {
        lines.close();
        child.stdin.end();
        child.kill();
        await closed.promise;
        provider.stop(true);
        rmSync(root, { recursive: true, force: true });
      }
    },
    16_000,
  );

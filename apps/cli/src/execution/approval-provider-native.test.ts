import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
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
import { claudeProjectInstructions } from "./approval-launch";

const codex = Bun.which("codex");
const claude = Bun.which("claude");

for (const foreign of [false, true])
  test.skipIf(!codex)(
    foreign
      ? "E1 native Codex identifies a foreign permission hook"
      : "E1 native Codex loads the pinned hook and starts an untrusted thread",
    async () => {
      const root = realpathSync(
        mkdtempSync(join(tmpdir(), "native-codex-approval-")),
      );
      const home = join(root, "codex");
      const cwd = join(root, "project");
      mkdirSync(home);
      mkdirSync(cwd);
      writeFileSync(
        join(home, "config.toml"),
        foreign
          ? '[hooks]\nPermissionRequest = [{matcher="*", hooks=[{type="command",command="printf ignored"}]}]\n'
          : "",
      );
      const child = spawn(
        codex!,
        ["app-server", "-c", codexApprovalHook("printf '{}'")],
        {
          cwd,
          env: {
            PATH: process.env.PATH,
            HOME: root,
            CODEX_HOME: home,
            XDG_CONFIG_HOME: join(root, "config"),
            XDG_STATE_HOME: join(root, "state"),
          },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      const lines = createInterface({ input: child.stdout });
      const closed = Promise.withResolvers<void>();
      let stderr = "";
      child.stderr.on("data", (value) => (stderr += String(value)));
      child.once("close", () => closed.resolve());
      let sequence = 0;
      const send = (value: object) =>
        child.stdin.write(JSON.stringify(value) + "\n");
      async function rpc(method: string, params: object) {
        const id = ++sequence;
        const response = Promise.withResolvers<unknown>();
        const receive = (line: string) => {
          const reply = JSON.parse(line);
          if (reply.id !== id) return;
          if (reply.error) response.reject(new Error(reply.error.message));
          else response.resolve(reply.result);
        };
        const timeout = setTimeout(
          () => response.reject(new Error(`${method} timed out: ${stderr}`)),
          5_000,
        );
        lines.on("line", receive);
        try {
          send({ id, method, params });
          return await response.promise;
        } finally {
          clearTimeout(timeout);
          lines.off("line", receive);
        }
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
        } else {
          expect(refusal).toBeUndefined();
          expect(
            await rpc("thread/start", {
              cwd,
              approvalPolicy: "untrusted",
              approvalsReviewer: "user",
              sandbox: "read-only",
              config: {
                "features.multi_agent": false,
                "features.view_image": false,
                web_search: "disabled",
              },
            }),
          ).toMatchObject({
            approvalPolicy: "untrusted",
            sandbox: { type: "readOnly" },
          });
        }
      } finally {
        lines.close();
        child.stdin.end();
        child.kill();
        await closed.promise;
        rmSync(root, { recursive: true, force: true });
      }
    },
    10_000,
  );

test.skipIf(!claude)(
  "E2 native Claude sends project instructions with automatic settings disabled",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "native-claude-approval-"));
    const home = join(root, "home");
    const cwd = join(root, "project");
    mkdirSync(home);
    mkdirSync(cwd);
    const marker = `approval-fixture-${crypto.randomUUID()}`;
    writeFileSync(join(cwd, "CLAUDE.md"), marker + "\n");
    const calls: Record<string, unknown>[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (!new URL(request.url).pathname.endsWith("/messages"))
          return Response.json({});
        calls.push((await request.json()) as Record<string, unknown>);
        return Response.json(
          {
            type: "error",
            error: {
              type: "invalid_request_error",
              message: "end offline approval fixture",
            },
          },
          { status: 400 },
        );
      },
    });
    try {
      const child = Bun.spawn(
        [
          claude!,
          "--print",
          "--output-format",
          "stream-json",
          "--input-format",
          "stream-json",
          "--verbose",
          "--permission-mode",
          "default",
          "--setting-sources",
          "",
          "--append-system-prompt",
          claudeProjectInstructions(cwd),
          "--permission-prompt-tool",
          "stdio",
          "--settings",
          '{"hooks":{}}',
        ],
        {
          cwd,
          env: {
            PATH: process.env.PATH,
            HOME: home,
            CLAUDE_CONFIG_DIR: join(home, ".claude"),
            ANTHROPIC_BASE_URL: String(server.url),
            ANTHROPIC_AUTH_TOKEN: "offline-fixture",
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          },
          stdin: "pipe",
          stdout: "ignore",
          stderr: "ignore",
        },
      );
      const timeout = setTimeout(() => child.kill(), 12_000);
      try {
        child.stdin.write(
          JSON.stringify({
            type: "user",
            message: {
              role: "user",
              content: [{ type: "text", text: "Offline fixture request" }],
            },
            parent_tool_use_id: null,
            session_id: "",
          }) + "\n",
        );
        await child.stdin.end();
        await child.exited;
        expect(calls.length).toBeGreaterThan(0);
        expect(JSON.stringify(calls.at(-1)?.system)).toContain(marker);
      } finally {
        clearTimeout(timeout);
        child.kill();
      }
    } finally {
      server.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  },
  16_000,
);

function anthropicStream(questions?: readonly unknown[]) {
  const events = [
    {
      type: "message_start",
      message: {
        id: "msg_native_fixture",
        type: "message",
        role: "assistant",
        model: "claude-opus-4-6",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: questions
        ? {
            type: "tool_use",
            id: "toolu_native_fixture",
            name: "AskUserQuestion",
            input: {},
          }
        : { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: questions
        ? {
            type: "input_json_delta",
            partial_json: JSON.stringify({ questions }),
          }
        : { type: "text_delta", text: "ANSWER_RECEIVED" },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: {
        stop_reason: questions ? "tool_use" : "end_turn",
        stop_sequence: null,
      },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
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

test.skipIf(!claude)(
  "E2 native Claude applies an AskUserQuestion option to the next model request",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "native-claude-question-"));
    const questions = [
      {
        question: "Which color?",
        header: "Color",
        multiSelect: false,
        options: [
          { label: "Blue", description: "Ocean" },
          { label: "Orange", description: "Fruit" },
        ],
      },
    ];
    const calls: unknown[] = [];
    const marker = "Native approval question fixture";
    writeFileSync(join(root, "CLAUDE.md"), marker + "\n");
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (!new URL(request.url).pathname.endsWith("/messages"))
          return Response.json({});
        calls.push(await request.json());
        return anthropicStream(calls.length === 1 ? questions : undefined);
      },
    });
    const child = spawn(
      claude!,
      [
        "--print",
        "--output-format=stream-json",
        "--input-format=stream-json",
        "--verbose",
        "--permission-mode=default",
        "--setting-sources",
        "",
        "--permission-prompt-tool=stdio",
      ],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          HOME: root,
          CLAUDE_CONFIG_DIR: join(root, ".claude"),
          ANTHROPIC_BASE_URL: String(server.url),
          ANTHROPIC_AUTH_TOKEN: "offline-fixture",
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        },
        stdio: ["pipe", "pipe", "ignore"],
      },
    );
    const timeout = setTimeout(() => child.kill(), 12_000);
    const lines = createInterface({ input: child.stdout });
    const closed = Promise.withResolvers<number | null>();
    child.once("close", (code) => closed.resolve(code));
    const send = (frame: object) =>
      child.stdin.write(JSON.stringify(frame) + "\n");
    let result: unknown;
    try {
      send({
        type: "user",
        message: {
          role: "user",
          content: [{ type: "text", text: "Ask which color" }],
        },
        parent_tool_use_id: null,
        session_id: "",
      });
      for await (const line of lines) {
        const frame = JSON.parse(line);
        if (
          frame.type === "control_request" &&
          frame.request.subtype === "can_use_tool"
        ) {
          expect(frame.request).toMatchObject({
            tool_name: "AskUserQuestion",
            input: { questions },
          });
          send({
            type: "control_response",
            response: {
              subtype: "success",
              request_id: frame.request_id,
              response: {
                behavior: "allow",
                toolUseID: frame.request.tool_use_id,
                updatedInput: {
                  questions,
                  answers: { "Which color?": "Blue" },
                },
              },
            },
          });
        }
        if (frame.type === "result") {
          result = frame.result;
          child.stdin.end();
        }
      }
      expect(await closed.promise).toBe(0);
      expect(result).toBe("ANSWER_RECEIVED");
      expect(calls).toHaveLength(2);
      expect(JSON.stringify(calls[0])).not.toContain(marker);
      expect(JSON.stringify(calls[1])).toContain(
        "Your questions have been answered",
      );
      expect(JSON.stringify(calls[1])).toContain("Blue");
    } finally {
      clearTimeout(timeout);
      child.stdin.end();
      child.kill();
      await closed.promise;
      server.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  },
  16_000,
);

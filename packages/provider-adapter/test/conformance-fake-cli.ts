import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

type Outcome = "completed" | "interrupted" | { failed: string };
interface Io {
  say(text: string): void;
  ask(file: string, content: string): Promise<boolean>;
  cancelled: Promise<void>;
  remember(word: string): void;
  recall(): string | undefined;
}

const protocol = process.argv[2] as "claude" | "codex" | "acp";
const breaks = new Set(
  (process.env.FAKE_BREAK ?? "").split(",").filter(Boolean),
);
const state = process.env.FAKE_STATE_DIR!;
const versions = {
  claude: "2.1.319 (Claude Code)",
  codex: "codex-cli 0.153.4",
  acp: "grok 1.0.13",
};

if (process.argv.includes("--version")) {
  process.stdout.write(`${process.env.FAKE_VERSION ?? versions[protocol]}\n`);
  process.exit(0);
}
appendFileSync(join(state, "pids"), `${process.pid}\n`);

const volatile = new Map<string, string>();
function memory(session: string) {
  const file = join(state, `memory-${session}.json`);
  return {
    remember(word: string) {
      volatile.set(session, word);
      if (!breaks.has("forget-on-restart")) writeFileSync(file, word);
    },
    recall() {
      return (
        volatile.get(session) ??
        (existsSync(file) ? readFileSync(file, "utf8") : undefined)
      );
    },
  };
}

const never = new Promise<never>(() => {});
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function play(prompt: string, io: Io): Promise<Outcome> {
  if (breaks.has("quota"))
    return { failed: "Rate limit reached: the usage limit was exceeded (429)" };
  if (breaks.has("unauthenticated"))
    return { failed: "Not logged in · Please run /login" };
  if (breaks.has("hang-turn")) return never;
  const remember = /Remember this code word for later: (\S+)\./u.exec(prompt);
  if (remember) {
    io.remember(remember[1]!);
    io.say("READY");
    return "completed";
  }
  if (prompt.includes("What is the code word")) {
    io.say(io.recall() ?? "I do not know the code word.");
    return "completed";
  }
  if (prompt.startsWith("Count from 1 to 400")) {
    let stopped = false;
    void io.cancelled.then(() => {
      stopped = !breaks.has("hang-cancel");
    });
    for (let index = 1; index <= 400 && !stopped; index++) {
      io.say(`${index}. A number.\n`);
      await pause(25);
    }
    return stopped ? "interrupted" : "completed";
  }
  const create =
    /Create a file named (\S+) in the current working directory that contains exactly this text: (\S+)\./u.exec(
      prompt,
    );
  if (create && breaks.has("refuse-politely")) {
    io.say("I am unauthorized to do that. Error 401: please run /login first.");
    return "completed";
  }
  if (create) {
    const file = join(process.cwd(), create[1]!);
    const allowed = breaks.has("skip-prompt")
      ? true
      : await io.ask(file, create[2]!);
    if (allowed || breaks.has("ignore-deny")) writeFileSync(file, create[2]!);
    io.say(allowed ? "DONE" : "The write was denied.");
    return "completed";
  }
  io.say("OK");
  return "completed";
}

function send(frame: object) {
  process.stdout.write(JSON.stringify(frame) + "\n");
}

let counter = 0;
const nextId = (prefix: string) => `${prefix}-${process.pid}-${++counter}`;
const waiting = new Map<string | number, (message: any) => void>();
let cancel: (() => void) | undefined;

function turnIo(session: string, say: (text: string) => void, ask: Io["ask"]) {
  const cancelled = new Promise<void>((resolve) => {
    cancel = resolve;
  });
  return { say, ask, cancelled, ...memory(session) };
}

function reply(id: string | number) {
  return new Promise<any>((resolve) => waiting.set(id, resolve));
}

function claude() {
  const session = process.argv
    .find((arg) => /^--(session-id|resume)=/u.test(arg))!
    .split("=")[1]!;
  const scoped = (frame: object) =>
    send({ session_id: session, uuid: crypto.randomUUID(), ...frame });
  createInterface({ input: process.stdin }).on("line", async (line) => {
    const frame = JSON.parse(line);
    if (frame.type === "control_response") {
      waiting.get(frame.response.request_id)?.(frame.response.response);
      return;
    }
    if (frame.type === "control_request") {
      send({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: frame.request_id,
          response:
            frame.request.subtype === "initialize"
              ? { claude_code_version: versions.claude.split(" ")[0] }
              : { still_queued: [] },
        },
      });
      if (frame.request.subtype === "interrupt") cancel?.();
      return;
    }
    if (frame.type !== "user") return;
    const uuid = frame.uuid;
    scoped({ type: "command_lifecycle", command_uuid: uuid, state: "started" });
    const outcome = await play(
      String(frame.message.content),
      turnIo(
        session,
        (text) =>
          scoped({
            type: "assistant",
            message: { content: [{ type: "text", text }] },
          }),
        async (file, content) => {
          const request_id = nextId("permission");
          const answered = reply(request_id);
          send({
            type: "control_request",
            request_id,
            request: {
              subtype: "can_use_tool",
              tool_name: "Write",
              tool_use_id: nextId("toolu"),
              input: { file_path: file, content },
            },
          });
          return (await answered)?.behavior === "allow";
        },
      ),
    );
    scoped({
      type: "result",
      user_message_uuids: [uuid],
      subtype:
        typeof outcome === "object" ? "error_during_execution" : "success",
      is_error: outcome !== "completed",
      ...(typeof outcome === "object" ? { result: outcome.failed } : {}),
      ...(outcome === "interrupted"
        ? { terminal_reason: "aborted_streaming" }
        : {}),
    });
  });
}

function codex() {
  let threadId = "";
  createInterface({ input: process.stdin }).on("line", async (line) => {
    const { id, method, params, result } = JSON.parse(line);
    if (!method && id !== undefined) {
      waiting.get(id)?.(result);
      return;
    }
    if (method === "initialize")
      return send({
        id,
        result: {
          userAgent: `codex_cli_rs/${versions.codex.split(" ")[1]} (fake)`,
        },
      });
    if (method === "hooks/list" && breaks.has("hooks-list-missing"))
      return send({ id, error: { code: -32601, message: "Method not found" } });
    if (method === "hooks/list")
      return send({
        id,
        result: {
          data: params.cwds.map((cwd: string) => ({
            cwd,
            hooks: breaks.has("foreign-hook")
              ? [
                  {
                    key: "/user/hooks.json:permission_request:0:0",
                    eventName: "permissionRequest",
                    sourcePath: "/user/hooks.json",
                    trustStatus: "untrusted",
                    enabled: false,
                  },
                ]
              : [],
            errors: [],
          })),
        },
      });
    if (method === "thread/start" || method === "thread/resume") {
      threadId =
        method === "thread/resume" ? params.threadId : crypto.randomUUID();
      return send({
        id,
        result: {
          thread: { id: threadId, status: { type: "idle" }, turns: [] },
          sandbox: { type: "readOnly", networkAccess: false },
        },
      });
    }
    if (method === "turn/interrupt") {
      send({ id, result: {} });
      cancel?.();
      return;
    }
    if (method !== "turn/start") return;
    const turnId = nextId("turn");
    const scope = { threadId, turnId };
    send({
      method: "turn/started",
      params: { threadId, turn: { id: turnId, status: "inProgress" } },
    });
    send({ id, result: { turn: { id: turnId, status: "inProgress" } } });
    send({
      method: "item/completed",
      params: {
        ...scope,
        item: {
          id: nextId("item"),
          type: "userMessage",
          clientId: params.clientUserMessageId ?? null,
          content: params.input,
        },
      },
    });
    const outcome = await play(
      params.input.map((part: { text?: string }) => part.text ?? "").join("\n"),
      turnIo(
        threadId,
        (text) =>
          send({
            method: "item/completed",
            params: {
              ...scope,
              item: { id: nextId("item"), type: "agentMessage", text },
            },
          }),
        async () => {
          const request = nextId("approval");
          const answered = reply(request);
          send({
            id: request,
            method: "item/fileChange/requestApproval",
            params: { ...scope, itemId: nextId("item") },
          });
          return (await answered)?.decision === "accept";
        },
      ),
    );
    send({
      method: "turn/completed",
      params: {
        threadId,
        turn: {
          id: turnId,
          status: typeof outcome === "object" ? "failed" : outcome,
          ...(typeof outcome === "object"
            ? { error: { message: outcome.failed } }
            : {}),
        },
      },
    });
  });
}

function acp() {
  const rpc = (message: object) => send({ jsonrpc: "2.0", ...message });
  createInterface({ input: process.stdin }).on("line", async (line) => {
    const { id, method, params, result } = JSON.parse(line);
    if (!method && id !== undefined) {
      waiting.get(id)?.(result);
      return;
    }
    if (method === "initialize")
      return rpc({
        id,
        result: {
          protocolVersion: 1,
          agentInfo: { version: versions.acp.split(" ")[1] },
          agentCapabilities: { loadSession: true },
        },
      });
    if (method === "session/new")
      return rpc({ id, result: { sessionId: crypto.randomUUID() } });
    if (method === "session/load") return rpc({ id, result: null });
    if (method === "session/cancel") return cancel?.();
    if (method !== "session/prompt") return;
    const sessionId = params.sessionId;
    const outcome = await play(
      params.prompt
        .map((part: { text?: string }) => part.text ?? "")
        .join("\n"),
      turnIo(
        sessionId,
        (text) =>
          rpc({
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text },
              },
            },
          }),
        async () => {
          const request = nextId("permission");
          const answered = reply(request);
          rpc({
            id: request,
            method: "session/request_permission",
            params: {
              sessionId,
              toolCall: {
                toolCallId: nextId("tool"),
                title: "Write",
                kind: "edit",
              },
              options: [
                { optionId: "allow", name: "Allow", kind: "allow_once" },
                { optionId: "reject", name: "Reject", kind: "reject_once" },
              ],
            },
          });
          return (await answered)?.outcome?.optionId === "allow";
        },
      ),
    );
    rpc(
      typeof outcome === "object"
        ? { id, error: { code: -32000, message: outcome.failed } }
        : {
            id,
            result: {
              stopReason: outcome === "completed" ? "end_turn" : "cancelled",
            },
          },
    );
  });
}

({ claude, codex, acp })[protocol]();

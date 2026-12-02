import { appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";

const version = process.env.FAKE_ACP_VERSION ?? "1.5.21";
const initVersion = process.env.FAKE_ACP_INIT_VERSION ?? version;

if (process.argv.includes("--version")) {
  process.stdout.write(`fake-acp ${version}\n`);
  process.exit(0);
}

const directory = process.argv[2]!;
const rpc = createInterface({ input: process.stdin });
let sessionId = "";
let promptId: number | string | undefined;
let pendingText = "";

function send(message: object) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
}

function record(file: string, entry: object) {
  appendFileSync(join(directory, file), JSON.stringify(entry) + "\n");
}

function finishPrompt(text: string) {
  send({
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      },
    },
  });
  if (promptId !== undefined)
    send({ id: promptId, result: { stopReason: "end_turn" } });
  promptId = undefined;
}

rpc.on("line", (line) => {
  const { id, method, params, result } = JSON.parse(line);
  switch (method) {
    case "initialize":
      send({
        id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "fake-acp", version: initVersion },
          agentCapabilities: { loadSession: true },
        },
      });
      return;
    case "session/new":
      sessionId = randomUUID();
      record("launches", { mode: "new", sessionId, cwd: params.cwd });
      send({ id, result: { sessionId } });
      return;
    case "session/load":
      sessionId = params.sessionId;
      record("launches", { mode: "load", sessionId, cwd: params.cwd });
      send({ id, result: null });
      return;
    case "session/prompt": {
      promptId = id;
      pendingText = params.prompt
        .map((block: { text?: string }) => block.text ?? "")
        .join("");
      record("writes", { sessionId, text: pendingText });
      if (!pendingText.includes("run a command")) {
        finishPrompt(`echo: ${pendingText}`);
        return;
      }
      send({
        id: "permission-1",
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: {
            toolCallId: "call-1",
            title: "rm -rf build",
            kind: "execute",
            rawInput: { command: "rm -rf build" },
          },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        },
      });
      return;
    }
    case "session/cancel":
      if (promptId !== undefined)
        send({ id: promptId, result: { stopReason: "cancelled" } });
      promptId = undefined;
      return;
    default:
      if (id === "permission-1" && result?.outcome) {
        record("answers", result.outcome);
        finishPrompt(`answered: ${result.outcome.optionId ?? "cancelled"}`);
      }
  }
});

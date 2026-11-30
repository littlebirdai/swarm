import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const directory = process.env.FAKE_CLAUDE_DIR;
const flag = process.argv.find((arg) => /^--(session-id|resume)=/u.test(arg));
if (!directory || !flag) process.exit(2);
const [mode, sessionId] = flag.slice(2).split("=") as [string, string];

appendFileSync(
  join(directory, "launches"),
  JSON.stringify({ mode, sessionId, pid: process.pid }) + "\n",
);
writeFileSync(join(directory, "pid"), String(process.pid));

function send(frame: object) {
  process.stdout.write(JSON.stringify(frame) + "\n");
}

function scoped(frame: object) {
  send({ session_id: sessionId, uuid: randomUUID(), ...frame });
}

function reply(requestId: string, response: object) {
  send({
    type: "control_response",
    response: { subtype: "success", request_id: requestId, response },
  });
}

function transcript(line: object) {
  const project = join(directory!, "projects", "fixture-project");
  mkdirSync(project, { recursive: true });
  appendFileSync(
    join(project, `${sessionId}.jsonl`),
    JSON.stringify(line) + "\n",
  );
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const frame = JSON.parse(line);
  if (frame.type === "control_request") {
    if (frame.request.subtype === "initialize")
      return reply(frame.request_id, { claude_code_version: "2.1.319" });
    if (frame.request.subtype === "interrupt")
      return reply(frame.request_id, { still_queued: [] });
    return reply(frame.request_id, {});
  }
  if (frame.type !== "user") return;
  appendFileSync(join(directory!, "writes"), line + "\n");
  const text =
    typeof frame.message.content === "string" ? frame.message.content : "";
  transcript({ type: "user", uuid: frame.uuid, text });
  scoped({
    type: "command_lifecycle",
    command_uuid: frame.uuid,
    state: "started",
  });
  scoped({
    type: "assistant",
    message: { content: [{ type: "text", text: `echo: ${text}` }] },
  });
  scoped({
    type: "result",
    subtype: "success",
    is_error: false,
    result: `echo: ${text}`,
    user_message_uuids: [frame.uuid],
  });
});

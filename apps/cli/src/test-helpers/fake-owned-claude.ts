import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

if (process.argv.includes("--version")) {
  if (process.env.FAKE_CLAUDE_VERSION_HANG)
    await new Promise(() => setInterval(() => {}, 60_000));
  process.stdout.write(
    `${process.env.FAKE_CLAUDE_VERSION ?? "2.1.319"} (Claude Code)\n`,
  );
  process.exit(0);
}

const directory = process.env.FAKE_CLAUDE_DIR;
const flag = process.argv.find((arg) => /^--(session-id|resume)=/u.test(arg));
if (!directory || !flag) process.exit(2);
const [mode, launched] = flag.slice(2).split("=") as [string, string];
let sessionId = launched;
let openTurnUuid: string | null = null;

appendFileSync(
  join(directory, "launches"),
  JSON.stringify({ mode, sessionId: launched, pid: process.pid }) + "\n",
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

function transcript(
  type: "user" | "assistant",
  content: unknown,
  uuid: string = randomUUID(),
) {
  const project = join(directory!, "projects", "fixture-project");
  mkdirSync(project, { recursive: true });
  appendFileSync(
    join(project, `${sessionId}.jsonl`),
    JSON.stringify({
      type,
      uuid,
      sessionId,
      timestamp: new Date().toISOString(),
      message: { role: type, content },
    }) + "\n",
  );
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const frame = JSON.parse(line);
  if (frame.type === "control_request") {
    if (frame.request.subtype === "initialize")
      return reply(frame.request_id, {
        claude_code_version:
          process.env.FAKE_CLAUDE_INIT_VERSION ??
          process.env.FAKE_CLAUDE_VERSION ??
          "2.1.319",
      });
    if (frame.request.subtype === "interrupt") {
      appendFileSync(join(directory!, "interrupts"), line + "\n");
      reply(frame.request_id, { still_queued: [] });
      if (openTurnUuid) {
        const uuid = openTurnUuid;
        openTurnUuid = null;
        scoped({
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          result: "interrupted",
          user_message_uuids: [uuid],
        });
      }
      return;
    }
    return reply(frame.request_id, {});
  }
  if (frame.type === "control_response") {
    appendFileSync(join(directory!, "responses"), line + "\n");
    return;
  }
  if (frame.type !== "user") return;
  appendFileSync(join(directory!, "writes"), line + "\n");
  const text =
    typeof frame.message.content === "string" ? frame.message.content : "";
  transcript("user", text, frame.uuid);
  scoped({
    type: "command_lifecycle",
    command_uuid: frame.uuid,
    state: "started",
  });
  if (text === "/clear") {
    scoped({ type: "conversation_reset" });
    sessionId = randomUUID();
    scoped({ type: "system", subtype: "init" });
    scoped({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "",
      user_message_uuids: [frame.uuid],
    });
    return;
  }
  if (text.startsWith("fail:")) {
    scoped({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      result: text.slice(5),
      user_message_uuids: [frame.uuid],
    });
    return;
  }
  if (text.startsWith("ask:")) {
    openTurnUuid = frame.uuid;
    send({
      type: "control_request",
      request_id: "ask-1",
      request: {
        subtype: "can_use_tool",
        tool_name: "AskUserQuestion",
        tool_use_id: "toolu_ask",
        input: {
          questions: [
            { question: text.slice(4), options: [{ label: "Blue" }] },
          ],
        },
      },
    });
    return;
  }
  if (text.startsWith("perm:")) {
    send({
      type: "control_request",
      request_id: "perm-1",
      request: {
        subtype: "can_use_tool",
        tool_name: "Bash",
        tool_use_id: "toolu_perm",
        description: text.slice(5),
        input: { command: text.slice(5) },
      },
    });
    return;
  }
  if (text.startsWith("plan:")) {
    send({
      type: "control_request",
      request_id: "plan-1",
      request: {
        subtype: "can_use_tool",
        tool_name: "ExitPlanMode",
        tool_use_id: "toolu_plan",
        description: "Approve plan",
        input: { plan: text.slice(5) },
      },
    });
    return;
  }
  if (text.startsWith("tool:")) {
    const toolUse = {
      type: "tool_use",
      id: "toolu_fixture",
      name: "Bash",
      input: { command: text.slice(5) },
    };
    const toolResult = {
      type: "tool_result",
      tool_use_id: "toolu_fixture",
      content: "fixture output",
    };
    transcript("assistant", [toolUse]);
    transcript("user", [toolResult]);
    scoped({ type: "assistant", message: { content: [toolUse] } });
    scoped({ type: "user", message: { content: [toolResult] } });
  }
  const answer = [{ type: "text", text: `echo: ${text}` }];
  transcript("assistant", answer);
  scoped({ type: "assistant", message: { content: answer } });
  scoped({
    type: "result",
    subtype: "success",
    is_error: false,
    result: `echo: ${text}`,
    user_message_uuids: [frame.uuid],
  });
});

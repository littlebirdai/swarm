import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const directory = process.argv[2]!;
const checkpoint = process.argv
  .find((arg) => /^--(session-id|resume)=/u.test(arg))
  ?.split("=")[1];
if (!checkpoint) process.exit(2);

function send(frame: object) {
  process.stdout.write(JSON.stringify(frame) + "\n");
}

function response(id: string, payload: object) {
  send({
    type: "control_response",
    response: { subtype: "success", request_id: id, response: payload },
  });
}

process.on("message", (command: any) => {
  if (!command || typeof command !== "object") return;
  for (const frame of command.frames ?? [])
    send({ session_id: checkpoint, ...frame });
  if (command.stderr) process.stderr.write(command.stderr + "\n");
  if (command.raw) process.stdout.write(command.raw + "\n");
  if (command.exit) process.stdout.write("", () => process.exit(command.exit));
  if (command.barrier)
    process.send?.({ type: "barrier", id: String(command.barrier) });
});

createInterface({ input: process.stdin }).on("line", (line) => {
  const frame = JSON.parse(line);
  if (
    frame.type === "control_request" &&
    frame.request.subtype === "initialize"
  ) {
    response(frame.request_id, {
      claude_code_version: process.env.FIXTURE_CLAUDE_VERSION ?? "2.1.319",
      ...(process.env.FIXTURE_CLAUDE_SUPPORTED_CONTROLS !== undefined
        ? {
            supported_control_requests:
              process.env.FIXTURE_CLAUDE_SUPPORTED_CONTROLS.split(",").filter(
                Boolean,
              ),
          }
        : {}),
    });
    if (process.env.FIXTURE_INIT_FRAME)
      send({
        type: "system",
        subtype: "init",
        session_id: checkpoint,
        uuid: "startup",
        model: "startup-model",
      });
    if (process.env.FIXTURE_INIT_EXIT)
      process.stdout.write("", () => process.exit(7));
    return;
  }
  if (frame.response?.request_id === "hold-write") return;
  appendFileSync(join(directory, "writes"), line + "\n");
  process.send?.({ type: "observed" });
  if (
    frame.type === "control_request" &&
    frame.request.subtype === "interrupt" &&
    !process.env.FIXTURE_HOLD_INTERRUPTS
  ) {
    response(frame.request_id, { still_queued: [] });
  }
});

writeFileSync(join(directory, "pid"), String(process.pid));
writeFileSync(
  join(directory, "session-env"),
  JSON.stringify({
    entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT,
    persistence: process.env.CLAUDE_CODE_FORCE_SESSION_PERSISTENCE,
    settingsSources:
      process.argv[process.argv.indexOf("--setting-sources") + 1],
    argv: process.argv.slice(3),
    nested: process.env.CLAUDECODE,
    child: process.env.CLAUDE_CODE_CHILD_SESSION,
    parent: process.env.CLAUDE_CODE_SESSION_ID,
  }),
);

import {
  appendFileSync,
  closeSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  watch,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

if (process.argv.includes("--version")) {
  if (process.env.FIXTURE_CODEX_VERSION_HANG)
    await new Promise(() => setInterval(() => {}, 60_000));
  const userAgent =
    process.env.FIXTURE_USER_AGENT ?? "codex_cli_rs/0.153.4 (fixture)";
  const version =
    process.env.FIXTURE_CODEX_VERSION ??
    userAgent.match(/\/(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/u)?.[1] ??
    "0.153.4";
  process.stdout.write(`codex-cli ${version}\n`);
  process.exit(0);
}

const directory = process.argv[2]!;
let hooksChecks = 0;
let threadId = "codex-fixture-thread";
let turnId = "";
let turns = 0;
let holdLiveness = false;
const held = new Map<string, number>();
const inbox = createInterface({ input: process.stdin });

function send(frame: object) {
  const line = JSON.stringify(frame) + "\n";
  if (process.env.FIXTURE_CLOSE_STDOUT) writeSync(1, line);
  else process.stdout.write(line);
}

function record(action: string, message: object) {
  appendFileSync(
    join(directory, "effects"),
    JSON.stringify({ action, message }) + "\n",
  );
  process.send?.({ type: "observed" });
}

function burst(method: string) {
  if (process.env.FIXTURE_BURST_METHOD !== method) return;
  for (
    let index = 0;
    index < Number(process.env.FIXTURE_BURST_COUNT ?? 35);
    index++
  ) {
    send({
      method: "thread/name/updated",
      params: { threadId, threadName: String(index) },
    });
  }
}

function largeFrames(count: number) {
  const payload = "x".repeat(6 * 1024 * 1024);
  for (let index = 0; index < count; index++)
    send({
      method: "thread/name/updated",
      params: { threadId, threadName: payload },
    });
}

inbox.on("line", (line) => {
  const message = JSON.parse(line);
  const { id, method, params, result, error } = message;
  switch (method) {
    case "initialize":
      send({
        id,
        result: {
          userAgent:
            process.env.FIXTURE_USER_AGENT ?? "codex_cli_rs/0.153.4 (fixture)",
          ...(process.env.FIXTURE_NO_EXPERIMENTAL_API
            ? { capabilities: { experimentalApi: false } }
            : {}),
        },
      });
      return;
    case "initialized":
      writeFileSync(join(directory, "initialized"), "");
      return;
    case "hooks/list": {
      const foreign = hooksChecks++ > 0 && process.env.FIXTURE_FOREIGN_HOOK;
      send({
        id,
        result: {
          data: params.cwds.map((cwd: string) => ({
            cwd,
            hooks: foreign
              ? [
                  {
                    key: "/user/hooks.json:permission_request:0:0",
                    eventName: "permissionRequest",
                    sourcePath: "/user/hooks.json",
                    trustStatus: "untrusted",
                    enabled: false,
                  },
                ]
              : process.argv.some((argument) => argument.startsWith("hooks="))
                ? [
                    {
                      key: "/<session-flags>/config.toml:pre_tool_use:0:0",
                      eventName: "preToolUse",
                      sourcePath: "/<session-flags>/config.toml",
                      trustStatus: "trusted",
                      enabled: true,
                    },
                  ]
                : [],
            errors: [],
          })),
        },
      });
      return;
    }
    case "thread/start":
    case "thread/resume": {
      const resumeTurn =
        method === "thread/resume"
          ? process.env.FIXTURE_RESUME_TURN_ID
          : undefined;
      if (method === "thread/resume") threadId = params.threadId;
      if (resumeTurn) turnId = resumeTurn;
      writeFileSync(join(directory, "thread-request"), JSON.stringify(message));
      send({
        id,
        result: {
          thread: {
            id: process.env.FIXTURE_WRONG_CHECKPOINT
              ? "wrong-thread"
              : threadId,
            status: {
              type:
                resumeTurn || process.env.FIXTURE_ACTIVE ? "active" : "idle",
            },
            turns: [
              { id: "historical-turn", status: "completed" },
              ...(resumeTurn ? [{ id: resumeTurn, status: "inProgress" }] : []),
            ],
          },
          sandbox: { type: "readOnly", networkAccess: false },
        },
      });
      return;
    }
    case "thread/read":
      record("liveness", message);
      if (!holdLiveness) send({ id, result: { thread: { id: threadId } } });
      return;
    case "turn/start": {
      record("steer", message);
      if (process.env.FIXTURE_START_ERROR) {
        send({
          id,
          error: { code: -32000, message: process.env.FIXTURE_START_ERROR },
        });
        return;
      }
      const turn = {
        id: (turnId = `actual-turn-${++turns}`),
        status: process.env.FIXTURE_TERMINAL_START ? "completed" : "inProgress",
        items: [],
      };
      if (
        process.env.FIXTURE_HOLD_START ||
        (process.env.FIXTURE_HOLD_SECOND && turns === 2)
      ) {
        held.set(method, id);
        return;
      }
      if (process.env.FIXTURE_COMPLETED_REPLY && turns === 1) {
        send({
          id,
          result: {
            turn: { ...turn, id: "historical-turn", status: "completed" },
          },
        });
        return;
      }
      if (!process.env.FIXTURE_REPLY_ONLY)
        send({ method: "turn/started", params: { threadId, turn } });
      burst(method);
      if (process.env.FIXTURE_LARGE_START) largeFrames(6);
      send({ id, result: { turn } });
      return;
    }
    case "turn/steer":
      record("steer", message);
      if (
        process.env.FIXTURE_HOLD_ALL_STEERS ||
        (process.env.FIXTURE_HOLD_FIRST_STEER && !held.has(method))
      ) {
        held.set(method, id);
        return;
      }
      burst(method);
      if (params.expectedTurnId !== turnId)
        send({ id, error: { code: -32602, message: "Unexpected turn" } });
      else
        send({
          id,
          result: {
            turnId: process.env.FIXTURE_WRONG_STEER ? "wrong-turn" : turnId,
          },
        });
      return;
    case "turn/interrupt":
      record("interrupt", message);
      burst(method);
      send({ id, result: process.env.FIXTURE_INVALID_INTERRUPT ? null : {} });
      return;
  }
  if (typeof id === "string" && id.startsWith("barrier:")) {
    if (process.send) process.send({ type: "barrier", id });
    else writeFileSync(join(directory, id), "");
  } else if (id === "hold-write" && error) {
    writeFileSync(join(directory, "hold-drained"), "");
  } else if (result) {
    record("answer", message);
  } else if (error) {
    record("rejected", message);
  }
});

function handleCommand(command: any) {
  if (!command || typeof command !== "object") return;
  if (command.exit) process.exit(0);
  if (command.closeStdout) closeSync(1);
  if (command.stderr) process.stderr.write(command.stderr + "\n");
  if (command.largeFrames) largeFrames(command.largeFrames);
  if (command.fill) {
    for (let index = 0; index <= 32; index++)
      send({
        method: "thread/name/updated",
        params: { threadId, threadName: String(index), fixtureBuffer: index },
      });
  }
  if (typeof command.holdLiveness === "boolean")
    holdLiveness = command.holdLiveness;
  if (command.frame) send(command.frame);
  if (command.raw) process.stdout.write(command.raw + "\n");
  if (command.rejectStart) {
    const id = held.get("turn/start");
    send({ id, error: { code: -32000, message: "Delayed refusal" } });
  }
  if (command.rejectSteer) {
    send({
      id: held.get("turn/steer"),
      error: { code: -32000, message: "Delayed steer refusal" },
    });
  }
  if (command.ackStart) {
    send({
      id: held.get("turn/start"),
      result: { turn: { id: turnId, status: "inProgress", items: [] } },
    });
  }
  if (command.barrier) send({ id: command.barrier, method: "fixture/barrier" });
}

if (process.send) {
  process.on("message", handleCommand);
} else {
  const drainCommands = () => {
    for (const name of readdirSync(directory)
      .filter((entry) => entry.endsWith(".command"))
      .sort()) {
      const file = join(directory, name);
      let raw: string;
      try {
        raw = readFileSync(file, "utf8");
        unlinkSync(file);
      } catch {
        continue;
      }
      handleCommand(JSON.parse(raw));
    }
  };
  watch(directory, drainCommands);
  drainCommands();
}

writeFileSync(join(directory, "pid"), String(process.pid));

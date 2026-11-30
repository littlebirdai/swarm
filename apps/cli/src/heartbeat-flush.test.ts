import { expect, test } from "bun:test";
import type {
  MachineConnection,
  MachineSupervisor,
} from "@codecast/edge-supervisor";
import { createEdgeMachineCoordinator } from "./heartbeat-flush.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import { strictStub } from "./test-helpers/strictStub.js";

const connection = (bearer: string): MachineConnection => ({
  siteUrl: "https://edge.invalid",
  bearer,
  boot: "boot",
  machine: "machine",
  liveAgents: 0,
  local: true,
});

const neverGiveUp = (reason: string) => {
  throw new Error(`the start gave up: ${reason}`);
};

function fakeMachine(calls: string[]) {
  return strictStub<MachineSupervisor>("edge machine", {
    connect: async (next) => {
      calls.push(`connect:${next.bearer}`);
    },
    ensureSessionHeartbeat: async (id, source) => {
      calls.push(`ensure:${id}:${source ?? "pane"}`);
    },
    stopSessionHeartbeat: async (id) => {
      calls.push(`stop:${id}`);
    },
    flushHeartbeats: async () => {
      calls.push("flush");
    },
    memoryParkingBudget: async () => 512,
    armWatchdog: async () => {
      calls.push("arm");
    },
    close: async () => {
      calls.push("close");
    },
  });
}

test("a failed start logs each attempt, retries, and replays the pending sessions in order", async () => {
  const logs: string[] = [];
  const calls: string[] = [];
  const edge = createEdgeMachineCoordinator({
    log: (line) => logs.push(line),
    retryDelaysMs: [1, 1],
  });
  let attempts = 0;
  edge.ensureSession("a");
  edge.ensureSession("b", "transcript");
  edge.stopSession("a");
  edge.ensureSession("c");
  edge.stopSession("c");
  edge.ensureSession("c");
  expect([...edge.pendingForTests()]).toEqual([
    ["b", "transcript"],
    ["c", "pane"],
  ]);
  await edge.runFlush();
  expect(await edge.memoryParkingBudget()).toBeUndefined();
  await edge.start(async () => {
    attempts++;
    if (attempts < 3) throw new Error(`down ${attempts}`);
    return fakeMachine(calls);
  }, neverGiveUp);
  await edge.flushMembershipForTests();
  expect(attempts).toBe(3);
  expect(logs).toEqual([
    "[EDGE] Supervisor start failed (attempt 1), session heartbeats wait for it; retrying in 1ms: down 1",
    "[EDGE] Supervisor start failed (attempt 2), session heartbeats wait for it; retrying in 1ms: down 2",
    "[EDGE] Supervisor started after 3 attempts",
  ]);
  expect(calls).toEqual(["ensure:b:transcript", "ensure:c:pane"]);
  expect(edge.pendingForTests().size).toBe(0);
  await edge.runFlush();
  expect(calls.at(-1)).toBe("flush");
  expect(await edge.memoryParkingBudget()).toBe(512);
});

test("membership ops run one after another in call order", async () => {
  const order: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const edge = createEdgeMachineCoordinator({ log: () => {} });
  edge.setMachineForTests(
    strictStub<MachineSupervisor>("edge machine", {
      ensureSessionHeartbeat: async () => {
        order.push("ensure:start");
        await gate;
        order.push("ensure:end");
      },
      stopSessionHeartbeat: async () => {
        order.push("stop");
      },
    }),
  );
  edge.ensureSession("a");
  edge.stopSession("a");
  await pollUntil(() => order.length === 1, "the first op starts");
  release();
  await edge.flushMembershipForTests();
  expect(order).toEqual(["ensure:start", "ensure:end", "stop"]);
});

test("an op that throws is logged and the next op still runs", async () => {
  const logs: string[] = [];
  const calls: string[] = [];
  const edge = createEdgeMachineCoordinator({ log: (line) => logs.push(line) });
  edge.setMachineForTests(
    strictStub<MachineSupervisor>("edge machine", {
      ensureSessionHeartbeat: (id) => {
        if (id === "bad") throw new Error("sync failure");
        calls.push(id);
        return Promise.resolve();
      },
    }),
  );
  edge.ensureSession("bad");
  edge.ensureSession("good");
  await edge.flushMembershipForTests();
  expect(calls).toEqual(["good"]);
  expect(logs).toEqual(["[EDGE] Supervisor heartbeat op failed: sync failure"]);
});

test("a pending ensure without a source is never downgraded, and a stop removes only pending entries", async () => {
  const calls: string[] = [];
  const edge = createEdgeMachineCoordinator({ log: () => {} });
  edge.ensureSession("app-server");
  edge.ensureSession("app-server", "transcript");
  edge.ensureSession("upgraded", "transcript");
  edge.ensureSession("upgraded");
  edge.stopSession("never-ensured");
  expect([...edge.pendingForTests()]).toEqual([
    ["app-server", "pane"],
    ["upgraded", "pane"],
  ]);
  await edge.start(async () => fakeMachine(calls), neverGiveUp);
  await edge.flushMembershipForTests();
  expect(calls).toEqual(["ensure:app-server:pane", "ensure:upgraded:pane"]);
});

test("the pending map keeps one entry per session and drops the oldest past its cap", () => {
  const logs: string[] = [];
  const edge = createEdgeMachineCoordinator({
    log: (line) => logs.push(line),
    pendingCap: 2,
  });
  edge.ensureSession("a");
  edge.ensureSession("b");
  edge.ensureSession("b", "transcript");
  edge.ensureSession("a");
  expect(logs).toEqual([]);
  edge.ensureSession("c");
  expect([...edge.pendingForTests().keys()]).toEqual(["b", "c"]);
  expect(logs).toEqual([
    "[EDGE] Supervisor not started: dropped the pending heartbeat of session a (cap 2)",
  ]);
});

test("a connection made before the start is connected once the supervisor starts", async () => {
  const calls: string[] = [];
  const edge = createEdgeMachineCoordinator({ log: () => {} });
  edge.connect(connection("old"));
  edge.connect(connection("new"));
  await edge.start(async () => fakeMachine(calls), neverGiveUp);
  expect(calls).toEqual(["connect:new"]);
  edge.connect(connection("later"));
  expect(calls).toEqual(["connect:new", "connect:later"]);
});

test("a start that keeps failing gives up after the last retry and asks the daemon to exit", async () => {
  const logs: string[] = [];
  const gaveUp: string[] = [];
  const edge = createEdgeMachineCoordinator({
    log: (line) => logs.push(line),
    retryDelaysMs: [1, 1],
  });
  let attempts = 0;
  await edge.start(
    async () => {
      attempts++;
      throw new Error(`down ${attempts}`);
    },
    (reason) => gaveUp.push(reason),
  );
  expect(attempts).toBe(3);
  expect(gaveUp).toEqual(["down 3"]);
  expect(logs.at(-1)).toBe(
    "[CRITICAL] [EDGE] Supervisor start failed 3 times; session heartbeats cannot run, so the daemon exits for its process supervisor to restart it: down 3",
  );
});

test("a started machine that cannot recover asks the daemon to exit once it is adopted", async () => {
  const logs: string[] = [];
  const gaveUp: string[] = [];
  const calls: string[] = [];
  const edge = createEdgeMachineCoordinator({ log: (line) => logs.push(line) });
  let exit!: (reason: string) => void;
  await edge.start(
    async (machineExit) => {
      exit = machineExit;
      return fakeMachine(calls);
    },
    (reason) => gaveUp.push(reason),
  );
  exit("edge-link failed 6 times within 600000ms");
  expect(gaveUp).toEqual(["edge-link failed 6 times within 600000ms"]);
  expect(logs).toEqual([
    "[CRITICAL] [EDGE] The machine service cannot recover, so the daemon exits for its process supervisor to restart it: edge-link failed 6 times within 600000ms",
  ]);
});

test("a machine exit after close does not ask the daemon to exit", async () => {
  const gaveUp: string[] = [];
  const edge = createEdgeMachineCoordinator({ log: () => {} });
  let exit!: (reason: string) => void;
  await edge.start(
    async (machineExit) => {
      exit = machineExit;
      return fakeMachine([]);
    },
    (reason) => gaveUp.push(reason),
  );
  await edge.close();
  exit("the main loop was held for 31000ms, past the 30000ms limit");
  expect(gaveUp).toEqual([]);
});

test("a second machine exit asks the daemon to exit only once", async () => {
  const gaveUp: string[] = [];
  const edge = createEdgeMachineCoordinator({ log: () => {} });
  let exit!: (reason: string) => void;
  await edge.start(
    async (machineExit) => {
      exit = machineExit;
      return fakeMachine([]);
    },
    (reason) => gaveUp.push(reason),
  );
  exit("edge-link failed 6 times within 600000ms");
  exit("the main loop was held for 31000ms, past the 30000ms limit");
  expect(gaveUp).toEqual(["edge-link failed 6 times within 600000ms"]);
});

test("an exit from a start attempt that was not adopted is ignored", async () => {
  const gaveUp: string[] = [];
  const calls: string[] = [];
  const edge = createEdgeMachineCoordinator({
    log: () => {},
    retryDelaysMs: [1],
  });
  const exits: Array<(reason: string) => void> = [];
  await edge.start(
    async (machineExit) => {
      exits.push(machineExit);
      if (exits.length === 1) throw new Error("down");
      return fakeMachine(calls);
    },
    (reason) => gaveUp.push(reason),
  );
  exits[0]!("edge-link failed 6 times within 600000ms");
  expect(gaveUp).toEqual([]);
  exits[1]!("delivery failed 6 times within 600000ms");
  expect(gaveUp).toEqual(["delivery failed 6 times within 600000ms"]);
});

test("an exit stops later starts", async () => {
  const gaveUp: string[] = [];
  const edge = createEdgeMachineCoordinator({ log: () => {} });
  let exit!: (reason: string) => void;
  await edge.start(
    async (machineExit) => {
      exit = machineExit;
      return fakeMachine([]);
    },
    (reason) => gaveUp.push(reason),
  );
  exit("edge-link failed 6 times within 600000ms");
  edge.setMachineForTests(undefined);
  let opened = 0;
  await edge.start(async () => {
    opened++;
    return fakeMachine([]);
  }, neverGiveUp);
  expect(opened).toBe(0);
});

test("arming the watchdog before the machine starts arms it on adoption", async () => {
  const calls: string[] = [];
  const edge = createEdgeMachineCoordinator({ log: () => {} });
  edge.armWatchdog();
  edge.armWatchdog();
  await edge.start(async () => fakeMachine(calls), neverGiveUp);
  await edge.flushMembershipForTests();
  expect(calls).toEqual(["arm"]);
});

test("arming the watchdog after the machine starts arms it at once", async () => {
  const calls: string[] = [];
  const edge = createEdgeMachineCoordinator({ log: () => {} });
  await edge.start(async () => fakeMachine(calls), neverGiveUp);
  edge.armWatchdog();
  await edge.flushMembershipForTests();
  expect(calls).toEqual(["arm"]);
});

test("close during a retry wait stops the retries", async () => {
  const edge = createEdgeMachineCoordinator({
    log: () => {},
    retryDelaysMs: [60_000],
  });
  let attempts = 0;
  const started = edge.start(async () => {
    attempts++;
    throw new Error("down");
  }, neverGiveUp);
  await pollUntil(() => attempts === 1, "the first start attempt");
  await edge.close();
  await started;
  expect(attempts).toBe(1);
  edge.ensureSession("after-close");
  expect(edge.pendingForTests().size).toBe(0);
});

test("close during a start that then fails logs no retry and returns at once", async () => {
  const logs: string[] = [];
  const edge = createEdgeMachineCoordinator({
    log: (line) => logs.push(line),
    retryDelaysMs: [60_000],
    closeStartWaitMs: 10_000,
  });
  let fail!: (err: Error) => void;
  const started = edge.start(
    () =>
      new Promise<MachineSupervisor>((_, reject) => {
        fail = reject;
      }),
    neverGiveUp,
  );
  const closing = edge.close();
  fail(new Error("down"));
  const outcome = await Promise.race([
    closing.then(() => "closed"),
    new Promise((resolve) => setTimeout(() => resolve("stalled"), 2_000)),
  ]);
  expect(outcome).toBe("closed");
  await started;
  expect(logs).toEqual([]);
});

test("close waits for a late start to close its supervisor", async () => {
  const calls: string[] = [];
  const late = createEdgeMachineCoordinator({ log: () => {} });
  let open!: (machine: MachineSupervisor) => void;
  const opening = late.start(
    () =>
      new Promise<MachineSupervisor>((resolve) => {
        open = resolve;
      }),
    neverGiveUp,
  );
  late.connect(connection("pending"));
  let releaseClose!: () => void;
  const closeGate = new Promise<void>((resolve) => {
    releaseClose = resolve;
  });
  let closed = false;
  const closing = late.close().then(() => {
    closed = true;
  });
  open(
    strictStub<MachineSupervisor>("late machine", {
      close: async () => {
        calls.push("close:start");
        await closeGate;
        calls.push("close:end");
      },
    }),
  );
  await pollUntil(() => calls.length === 1, "the late supervisor close");
  expect(closed).toBe(false);
  releaseClose();
  await closing;
  await opening;
  expect(calls).toEqual(["close:start", "close:end"]);
});

test("close gives up waiting for a start that never settles", async () => {
  const logs: string[] = [];
  const edge = createEdgeMachineCoordinator({
    log: (line) => logs.push(line),
    closeStartWaitMs: 20,
  });
  void edge.start(() => new Promise<MachineSupervisor>(() => {}), neverGiveUp);
  await edge.close();
  expect(logs).toEqual([
    "[EDGE] Supervisor start did not settle within 20ms of close",
  ]);
});

import type {
  MachineConnection,
  MachineSupervisor,
  MemoryBrakeSample,
  StartDecision,
  StartRequest,
} from "@codecast/edge-supervisor";

const START_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000];
const PENDING_SESSION_CAP = 4_096;
const CLOSE_START_WAIT_MS = 5_000;

type PendingSource = "pane" | "transcript";

type OpenMachine = (
  exit: (reason: string) => void,
) => Promise<MachineSupervisor>;

export function createEdgeMachineCoordinator(deps: {
  log: (msg: string) => void;
  retryDelaysMs?: readonly number[];
  pendingCap?: number;
  closeStartWaitMs?: number;
}) {
  const retryDelaysMs = deps.retryDelaysMs ?? START_RETRY_DELAYS_MS;
  const pendingCap = deps.pendingCap ?? PENDING_SESSION_CAP;
  const closeStartWaitMs = deps.closeStartWaitMs ?? CLOSE_START_WAIT_MS;
  const pending = new Map<string, PendingSource>();
  let pendingConnection: MachineConnection | undefined;
  let machine: MachineSupervisor | undefined;
  let stopped = false;
  let exited = false;
  let watchdogArmed = false;
  let activeStart: Promise<void> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let wakeRetry: (() => void) | undefined;
  let lastOp: Promise<void> = Promise.resolve();

  function send(op: (m: MachineSupervisor) => Promise<void>): void {
    const current = machine;
    if (!current || stopped) return;
    lastOp = lastOp
      .then(() => (stopped ? undefined : op(current)))
      .catch((err) => {
        if (!stopped)
          deps.log(
            `[EDGE] Supervisor heartbeat op failed: ${err instanceof Error ? err.message : String(err)}`,
          );
      });
  }

  function connectNow(
    current: MachineSupervisor,
    connection: MachineConnection,
  ): void {
    void current
      .connect(connection)
      .catch(() => deps.log("[EDGE] Supervisor link failed"));
  }

  function recordEnsure(sessionId: string, source: PendingSource): void {
    const existing = pending.get(sessionId);
    if (existing === "pane") return;
    if (existing === undefined && pending.size >= pendingCap) {
      const oldest = pending.keys().next().value;
      if (oldest !== undefined) {
        pending.delete(oldest);
        deps.log(
          `[EDGE] Supervisor not started: dropped the pending heartbeat of session ${oldest} (cap ${pendingCap})`,
        );
      }
    }
    pending.set(sessionId, source);
  }

  function adopt(started: MachineSupervisor): void {
    machine = started;
    const connection = pendingConnection;
    pendingConnection = undefined;
    if (connection) connectNow(started, connection);
    if (watchdogArmed) send((m) => m.armWatchdog());
    const replay = [...pending];
    pending.clear();
    for (const [sessionId, source] of replay)
      send((m) =>
        m.ensureSessionHeartbeat(
          sessionId,
          source === "transcript" ? "transcript" : undefined,
        ),
      );
  }

  function waitBeforeRetry(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      wakeRetry = resolve;
      retryTimer = setTimeout(resolve, ms);
      retryTimer.unref?.();
    }).then(() => {
      retryTimer = undefined;
      wakeRetry = undefined;
    });
  }

  async function runStart(
    open: OpenMachine,
    giveUp: (reason: string) => void,
  ): Promise<void> {
    const exitOnce = (reason: string): void => {
      if (exited) return;
      exited = true;
      giveUp(reason);
    };
    for (let attempt = 0; !stopped && !exited; attempt++) {
      let adopted: MachineSupervisor | undefined;
      const exit = (reason: string): void => {
        if (stopped || exited || !adopted || machine !== adopted) return;
        deps.log(
          `[CRITICAL] [EDGE] The machine service cannot recover, so the daemon exits for its process supervisor to restart it: ${reason}`,
        );
        exitOnce(reason);
      };
      try {
        const started = await open(exit);
        if (stopped || exited) {
          await started.close().catch(() => {});
          return;
        }
        adopt(started);
        adopted = started;
        if (attempt > 0)
          deps.log(`[EDGE] Supervisor started after ${attempt + 1} attempts`);
        return;
      } catch (err) {
        if (stopped || exited) return;
        const reason = err instanceof Error ? err.message : String(err);
        const delay = retryDelaysMs[attempt];
        if (delay === undefined) {
          deps.log(
            `[CRITICAL] [EDGE] Supervisor start failed ${attempt + 1} times; session heartbeats cannot run, so the daemon exits for its process supervisor to restart it: ${reason}`,
          );
          exitOnce(reason);
          return;
        }
        deps.log(
          `[EDGE] Supervisor start failed (attempt ${attempt + 1}), session heartbeats wait for it; retrying in ${delay}ms: ${reason}`,
        );
        await waitBeforeRetry(delay);
      }
    }
  }

  function start(
    open: OpenMachine,
    giveUp: (reason: string) => void,
  ): Promise<void> {
    if (activeStart) return activeStart;
    if (machine || stopped) return Promise.resolve();
    const run = runStart(open, giveUp).finally(() => {
      if (activeStart === run) activeStart = undefined;
    });
    activeStart = run;
    return run;
  }

  async function waitForStart(): Promise<void> {
    const current = activeStart;
    if (!current) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), closeStartWaitMs);
      timer.unref?.();
    });
    const outcome = await Promise.race([
      current.then(() => "done" as const),
      timedOut,
    ]);
    clearTimeout(timer);
    if (outcome === "timeout")
      deps.log(
        `[EDGE] Supervisor start did not settle within ${closeStartWaitMs}ms of close`,
      );
  }

  return {
    start,
    connect: (connection: MachineConnection): void => {
      if (stopped) return;
      if (machine) connectNow(machine, connection);
      else pendingConnection = connection;
    },
    ensureSession: (sessionId: string, source?: "transcript"): void => {
      if (stopped) return;
      if (machine) send((m) => m.ensureSessionHeartbeat(sessionId, source));
      else recordEnsure(sessionId, source ?? "pane");
    },
    stopSession: (sessionId: string | undefined): void => {
      if (!sessionId || stopped) return;
      if (machine) send((m) => m.stopSessionHeartbeat(sessionId));
      else pending.delete(sessionId);
    },
    runFlush: async (): Promise<void> => {
      if (stopped || !machine) return;
      await lastOp;
      if (stopped || !machine) return;
      await machine.flushHeartbeats();
    },
    armWatchdog: (): void => {
      if (stopped || watchdogArmed) return;
      watchdogArmed = true;
      send((m) => m.armWatchdog());
    },
    memoryParkingBudget: async (): Promise<number | undefined> =>
      stopped || !machine
        ? undefined
        : machine.memoryParkingBudget().catch(() => undefined),
    observeHostMemory: (sample: MemoryBrakeSample): void => {
      if (stopped || !machine) return;
      void machine.observeHostMemory(sample).catch(() => {});
    },
    decideStart: async (
      request: StartRequest,
    ): Promise<StartDecision | undefined> => {
      if (stopped) throw new Error("the machine supervisor is closed");
      return machine ? machine.decideStart(request) : undefined;
    },
    close: async (): Promise<void> => {
      stopped = true;
      pending.clear();
      pendingConnection = undefined;
      if (retryTimer) clearTimeout(retryTimer);
      wakeRetry?.();
      await waitForStart();
      const current = machine;
      machine = undefined;
      await current?.close().catch(() => {});
    },
    pendingForTests: () => new Map(pending),
    setMachineForTests: (next: MachineSupervisor | undefined): void => {
      machine = next;
      stopped = false;
      activeStart = undefined;
      pending.clear();
      pendingConnection = undefined;
      lastOp = Promise.resolve();
    },
    flushMembershipForTests: () => lastOp,
  };
}

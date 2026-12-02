import { openSupervisorBus, startMachine } from "@codecast/edge-supervisor";
import {
  edgeSupervisorForTests,
  heartbeatFlushHostForTests,
} from "../daemon.js";

export async function startTestHeartbeatSupervisor(): Promise<
  () => Promise<void>
> {
  const bus = await openSupervisorBus();
  const machine = await startMachine({
    bus,
    log: () => {},
    exit: () => {},
    heartbeatFlush: heartbeatFlushHostForTests(),
  });
  edgeSupervisorForTests.setMachineForTests(machine);
  return async () => {
    await edgeSupervisorForTests.close();
    edgeSupervisorForTests.setMachineForTests(undefined);
    await bus.dispose();
  };
}

export async function withTestHeartbeatSupervisor<T>(
  run: () => Promise<T>,
): Promise<T> {
  const stop = await startTestHeartbeatSupervisor();
  try {
    return await run();
  } finally {
    await stop();
  }
}

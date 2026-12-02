import { afterAll, expect, spyOn, test } from "bun:test";
import { patchEnv } from "@codecast/test-helpers/patchEnv";
import {
  openSupervisorBus,
  startMachine,
  type SupervisorBusHandle,
} from "@codecast/edge-supervisor";
import { hashToken } from "../../server/convex/apiTokens";
import { serverTest } from "../../server/test-helpers/database.testkit";
import { fixtureRows } from "../../server/test-helpers/rows.testkit";
import { pollUntil } from "./test-helpers/pollUntil.js";

const testBuses: SupervisorBusHandle[] = [];
async function testBus(): Promise<SupervisorBusHandle> {
  const bus = await openSupervisorBus();
  testBuses.push(bus);
  return bus;
}
afterAll(async () => {
  for (const bus of testBuses.splice(0)) await bus.dispose();
});

const fetchTarget: {
  fetch(...args: Parameters<typeof fetch>): ReturnType<typeof fetch>;
} = globalThis;

const machine = "edge-test-machine";
const secret = "edge-test-secret";
const bearer = `${secret}.${machine}`;
const serverEnv = {
  CODECAST_EDGE_MEMORY_PARKING_BYTES: "536870912",
};

test("the supervisor negotiates through the real hello route and reports the parking budget", async () => {
  const t = serverTest();
  const tokenHash = await hashToken(secret);
  await t.run(async ({ db }) => {
    const user = await fixtureRows(db, "edge integration").user();
    await db.insert("api_tokens", {
      user_id: user,
      name: "edge test",
      token_hash: tokenHash,
      created_at: 0,
      last_used_at: 0,
      device_id: machine,
    });
  });
  const logs: string[] = [];
  const paths: string[] = [];
  const fetchMock = spyOn(fetchTarget, "fetch").mockImplementation(
    async (input, init) => {
      const path = new URL(String(input)).pathname;
      paths.push(path);
      return t.fetch(path, init);
    },
  );
  let supervisor: Awaited<ReturnType<typeof startMachine>> | undefined;
  const restoreEnv = patchEnv(serverEnv);
  try {
    supervisor = await startMachine({
      bus: await testBus(),
      log: (line) => logs.push(line),
      exit: () => {},
    });
    const activeSupervisor = supervisor;
    expect(await supervisor.memoryParkingBudget()).toBeUndefined();
    await supervisor.connect({
      siteUrl: "https://edge.invalid",
      bearer,
      machine,
      boot: "e2e",
      liveAgents: 2,
      local: true,
    });
    await pollUntil(
      async () => (await activeSupervisor.memoryParkingBudget()) === 536870912,
      "parking budget from the hello policy",
    );
    expect(paths).toEqual(["/edge/v1/hello"]);
    expect(
      await t.run(({ db }) => db.query("ip_rate_limits").collect()),
    ).toMatchObject([{ count: 1 }]);
    expect(await t.run(({ db }) => db.query("devices").collect())).toEqual([]);
    expect(logs).toEqual([]);
  } finally {
    try {
      await supervisor?.close();
    } finally {
      restoreEnv();
      fetchMock.mockRestore();
    }
  }
});

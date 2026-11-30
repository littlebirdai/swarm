import { expect, test } from "bun:test";
import { until } from "../../../../tests/codex-driver-parity/peers.js";
import { strictStub } from "../test-helpers/strictStub.js";
import { OwnedBootRegistration } from "./boot-registration.js";
import type { ConvexExecutionControlPlane } from "./convexControlPlane.js";
import { InMemoryExecutionOperationJournal } from "./local-journal.js";

function fixture(
  registerBoot: ConvexExecutionControlPlane["registerBoot"],
  onStale = () => {},
) {
  return new OwnedBootRegistration({
    controlPlane: strictStub<ConvexExecutionControlPlane>("control plane", {
      startBoot: async () => 17,
      registerBoot,
    }),
    ownerDeviceId: "device",
    daemonBootId: "boot",
    ownedAgents: () => [],
    onLog: () => {},
    onAccept: () => {},
    onStale,
    journal: new InMemoryExecutionOperationJournal(),
  });
}

test("registration retries a failed report with the same boot and a fresh sequence", async () => {
  const reports: Array<[number, number]> = [];
  const registration = fixture(async ({ bootNumber, seq }) => {
    reports.push([bootNumber, seq]);
    if (seq === 1) throw new Error("temporarily unavailable");
    return "accepted";
  });
  try {
    await registration.allocate();
    await until(() => reports.length === 2, "boot registration retries");
    expect(reports).toEqual([
      [17, 1],
      [17, 2],
    ]);
  } finally {
    registration.stop();
  }
});

test("a stale boot stops registration and signals daemon shutdown", async () => {
  const shutdown = Promise.withResolvers<void>();
  let reports = 0;
  const registration = fixture(async () => {
    reports++;
    throw Object.assign(new Error("replaced boot"), {
      data: { code: "stale_boot" },
    });
  }, shutdown.resolve);
  await registration.allocate();
  await shutdown.promise;
  await registration.allocate();
  expect(reports).toBe(1);
});

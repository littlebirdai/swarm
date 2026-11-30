import { expect, test } from "bun:test";
import { until } from "../../../../tests/codex-driver-parity/peers.js";
import { strictStub } from "../test-helpers/strictStub.js";
import {
  OwnedBootRegistration,
  type OwnedBootRegistrationOptions,
} from "./boot-registration.js";
import type { ConvexExecutionControlPlane } from "./convexControlPlane.js";
import { OwnedProfileSet } from "./driver.js";
import { InMemoryExecutionOperationJournal } from "./local-journal.js";

function fixture(
  registerBoot: ConvexExecutionControlPlane["registerBoot"],
  onStale = () => {},
  options: Partial<
    Pick<OwnedBootRegistrationOptions, "profiles" | "onAccept">
  > = {},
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
    ...options,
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

test("a late reply cannot accept a superseded registration snapshot", async () => {
  const initial = Promise.withResolvers<"accepted">();
  const accepted: number[] = [];
  const sent: number[] = [];
  const profiles = new OwnedProfileSet(
    [],
    async () => {
      throw new Error("driver temporarily unavailable");
    },
    () => {},
  );
  const registration = fixture(
    async ({ seq }) => {
      sent.push(seq);
      return seq === 1 ? initial.promise : "accepted";
    },
    undefined,
    {
      profiles,
      onAccept: () => accepted.push(sent.at(-1) ?? 0),
    },
  );
  try {
    registration.startWorkFeed();
    await registration.allocate();
    await registration.probe();
    await until(() => accepted.includes(2), "the newer snapshot is accepted");
    initial.resolve("accepted");
    await initial.promise;
    await Bun.sleep(0);
    expect(sent).toEqual([1, 2]);
    expect(accepted).toEqual([0, 2]);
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

import { expect, mock, test } from "bun:test";
import { FENCED_RUNTIME_CAPABILITIES } from "@codecast/agent-clients/executionBinding";
import { WatchAdoptRunner } from "./watch-adopt";
import { WatchAdoptFeed } from "./watch-adopt-feed";
import type { ExecutionConvexTransport } from "./convexControlPlane";
import { pollUntil } from "../test-helpers/pollUntil";
import type { EnsureBindingRequest } from "./types";

const adoption = { conversationId: "session", adoptEpoch: 3 };
const request: EnsureBindingRequest = {
  target: {
    conversationId: "session",
    epoch: 3,
    requestedAgent: "claude",
    transport: "sdk",
    projectPath: "/repo",
  },
  configuration: { revision: 1 },
  ownerDeviceId: "machine",
  daemonBootId: "boot",
  protocolVersion: 1,
  requiredCapabilities: FENCED_RUNTIME_CAPABILITIES,
  trigger: "recovery",
};

function fixture() {
  const claimAdopt = mock(
    async (
      _adoption: typeof adoption,
    ): Promise<
      { ok: true; request: EnsureBindingRequest } | { ok: false; error: string }
    > => ({ ok: true, request }),
  );
  const launchOwned = mock(async (_request: EnsureBindingRequest) => ({
    epoch: 3,
  }));
  const completeAdopt = mock(async () => {});
  const failAdopt = mock(async () => {});
  return {
    runner: new WatchAdoptRunner({
      claimAdopt,
      launchOwned,
      completeAdopt,
      failAdopt,
    }),
    claimAdopt,
    launchOwned,
    completeAdopt,
    failAdopt,
  };
}

test("the runner claims, launches and completes the adopted epoch once", async () => {
  const { runner, claimAdopt, launchOwned, completeAdopt, failAdopt } =
    fixture();
  await Promise.all([runner.run(adoption), runner.run(adoption)]);
  expect(claimAdopt).toHaveBeenCalledTimes(1);
  expect(claimAdopt).toHaveBeenCalledWith(adoption);
  expect(launchOwned).toHaveBeenCalledWith(request);
  expect(completeAdopt).toHaveBeenCalledWith(adoption, 3);
  expect(failAdopt).not.toHaveBeenCalled();
});

test("launch failure reports failure at the claimed epoch", async () => {
  const { runner, launchOwned, completeAdopt, failAdopt } = fixture();
  launchOwned.mockRejectedValueOnce(new Error("Launch failed"));
  await runner.run(adoption);
  expect(failAdopt).toHaveBeenCalledWith(
    adoption,
    "Owned session could not start",
  );
  expect(completeAdopt).not.toHaveBeenCalled();
});

test("the runner ignores a stale adoption", async () => {
  const { runner, claimAdopt, launchOwned, completeAdopt, failAdopt } =
    fixture();
  claimAdopt.mockResolvedValueOnce({ ok: false, error: "stale_epoch" });
  await runner.run(adoption);
  expect(launchOwned).not.toHaveBeenCalled();
  expect(completeAdopt).not.toHaveBeenCalled();
  expect(failAdopt).not.toHaveBeenCalled();
});

test("the runner does not claim a settled adoption again", async () => {
  const { runner, claimAdopt } = fixture();
  await runner.run(adoption);
  await runner.run(adoption);
  expect(claimAdopt).toHaveBeenCalledTimes(1);
});

function feedFixture(
  complete: (conversationId: string) => Promise<unknown>,
  launch: (request: EnsureBindingRequest) => Promise<{ epoch: number }> = (
    owned,
  ) => Promise.resolve({ epoch: owned.target.epoch }),
) {
  const calls: string[] = [];
  const closed: Array<[string, number]> = [];
  let publish: (value: unknown) => void = () => {};
  const transport: ExecutionConvexTransport = {
    async executionControlQuery() {
      throw new Error("unexpected query");
    },
    subscribeExecutionControlQuery(name, _args, onUpdate) {
      expect(name).toBe("sessionAdopt:listAdoptions");
      publish = onUpdate;
      return () => {};
    },
    async executionControlMutation(name, args) {
      const conversationId = String(args.conversation_id);
      calls.push(`${name}:${conversationId}`);
      if (name === "sessionAdopt:claimAdopt")
        return {
          ok: true,
          request: {
            ...request,
            target: { ...request.target, conversationId },
          },
        };
      if (name === "sessionAdopt:completeAdopt")
        return complete(conversationId);
      return { ok: true };
    },
  };
  const feed = new WatchAdoptFeed({
    transport,
    ownerDeviceId: "machine",
    daemonBootId: "boot",
    launchOwned: launch,
    closeUnclaimed: async (id, epoch) => {
      closed.push([id, epoch]);
    },
    log: () => {},
  });
  feed.start();
  return { feed, calls, closed, publish: (value: unknown) => publish(value) };
}

for (const [label, complete] of [
  ["a refused", async () => ({ ok: false, error: "adopt_owner_changed" })],
  [
    "a thrown",
    async () => {
      throw new Error("network");
    },
  ],
] as const)
  test(`${label} completion closes the launched child`, async () => {
    const f = feedFixture(complete);
    f.publish([adoption]);
    await pollUntil(() => f.closed.length > 0, "the launched child closed");
    await f.feed.close();
    expect(f.closed).toEqual([["session", 3]]);
    expect(f.feed.retain(new Set())).toEqual(new Set());
  });

test("an accepted completion keeps the launched child", async () => {
  const f = feedFixture(async () => ({ ok: true }));
  f.publish([adoption]);
  await pollUntil(
    () => f.calls.includes("sessionAdopt:completeAdopt:session"),
    "the adoption completed",
  );
  await f.feed.close();
  expect(f.closed).toEqual([]);
  expect([...f.feed.retain(new Set())]).toHaveLength(1);
});

test("repeated feed updates claim each adoption once and conversations run independently", async () => {
  let release: () => void = () => {};
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = feedFixture(
    async () => ({ ok: true }),
    async (owned) => {
      if (owned.target.conversationId === "slow") await blocked;
      return { epoch: owned.target.epoch };
    },
  );
  const slow = { conversationId: "slow", adoptEpoch: 3 };
  f.publish([slow, adoption]);
  f.publish([slow, adoption]);
  await pollUntil(
    () => f.calls.includes("sessionAdopt:completeAdopt:session"),
    "the unblocked adoption completed",
  );
  expect(f.calls).not.toContain("sessionAdopt:completeAdopt:slow");
  release();
  await pollUntil(
    () => f.calls.includes("sessionAdopt:completeAdopt:slow"),
    "the slow adoption completed",
  );
  await f.feed.close();
  expect(
    f.calls.filter((call) => call.startsWith("sessionAdopt:claimAdopt")),
  ).toEqual([
    "sessionAdopt:claimAdopt:slow",
    "sessionAdopt:claimAdopt:session",
  ]);
});

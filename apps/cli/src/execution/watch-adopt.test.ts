import { expect, mock, test } from "bun:test";
import { FENCED_RUNTIME_CAPABILITIES } from "@codecast/agent-clients/executionBinding";
import {
  assertRemoteInputAllowed,
  WatchAdoptRunner,
  WatchOnlyInjectionRefusedError,
} from "./watch-adopt";
import { SyncService } from "../syncService";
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

test("watch-only states make zero tmux pastes", () => {
  const paste = mock(() => {});
  for (const phase of [
    "observed",
    "adopt_requested",
    "adopting",
    "adopt_failed",
  ] as const) {
    expect(() => {
      assertRemoteInputAllowed({ phase, adoptEpoch: 3 });
      paste();
    }).toThrow(WatchOnlyInjectionRefusedError);
  }
  expect(paste).not.toHaveBeenCalled();
});

test("daemon transport refuses a legacy claim before calling Convex", async () => {
  const mutate = mock(async () => ({ _id: "legacy-message" }));
  const transport = {
    guarded: (operation: () => Promise<unknown>) => operation(),
    mutate,
  } as unknown as SyncService;
  expect(
    await SyncService.prototype.claimPendingMessageForDelivery.call(
      transport,
      "legacy-message",
    ),
  ).toBeNull();
  expect(mutate).not.toHaveBeenCalled();
});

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

import { expect, test } from "bun:test";
import { until } from "../../../../tests/codex-driver-parity/peers.js";
import { fixture, item, pending } from "./codex-owned-pilot-fixture.js";
import { strictStub } from "../test-helpers/strictStub.js";
import {
  CodexOwnedChildren,
  ParkedPilotRegistry,
} from "./codex-owned-children.js";
import type { CodexOwnedPilot } from "./codex-owned-pilot.js";
import type { OwnedRuntimeProfile } from "./driver.js";

async function started() {
  const f = fixture("receipt");
  f.initial([item(f.pilotRequest)]);
  await f.runtime.start();
  await until(
    () => f.pilot.getProcessIds().length === 1,
    "the owned child starts",
  );
  return f;
}

test("a session that leaves the feed closes its owned child", async () => {
  const f = await started();
  try {
    expect(f.pilot.ownsThread(f.deliveryThread)).toBe(true);
    f.workSubscription().onUpdate([]);
    await until(
      () =>
        f.pilot.getProcessIds().length === 0 &&
        !f.pilot.ownsThread(f.deliveryThread),
      "the child closes and releases thread ownership",
    );
  } finally {
    await f.dispose();
  }
});

test("a binding that is no longer ready closes its owned child", async () => {
  const f = await started();
  try {
    const ready = item(f.pilotRequest, f.ready(f.pilotRequest));
    f.workSubscription().onUpdate([
      {
        ...ready,
        bindings: ready.bindings.map((binding) => ({
          ...binding,
          state: "stopped",
        })),
      },
    ]);
    await until(() => f.pilot.getProcessIds().length === 0, "the child closes");
  } finally {
    await f.dispose();
  }
});

test("forgetting a conversation closes its owned child", async () => {
  const f = await started();
  try {
    f.runtime.forgetConversation("pilot");
    await until(
      () =>
        f.pilot.getProcessIds().length === 0 &&
        f.pilot.parkedRecord("pilot", 1) === undefined,
      "the child closes and leaves no parked record",
    );
  } finally {
    await f.dispose();
  }
});

test("a failed successor handoff closes the unclaimed successor child", async () => {
  const f = await started();
  try {
    f.successor.requiredCapabilities = f.pilotRequest.requiredCapabilities;
    const current = f.ready(f.pilotRequest);
    f.failNextActivation();
    await f.runtime.processWorkUpdate([
      {
        ...item(f.pilotRequest, current),
        pendingEpoch: 2,
        pendingPolicy: "drain-current",
        bindings: [pending(f.pilotRequest, current), pending(f.successor)],
      },
    ]);
    expect(f.ready(f.successor).handle.startsWith("owned-codex-v1:")).toBe(
      true,
    );
    expect(f.logs.join("\n")).toContain("activation failed");
    await until(
      () => f.pilot.getProcessIds().length === 0,
      "the successor child closes",
    );
  } finally {
    await f.dispose();
  }
});

test("a newer feed that starts a child while an older feed processes keeps the child", async () => {
  const f = fixture("receipt");
  try {
    await f.runtime.start();
    const paused = f.pauseNextClaimStart();
    f.workSubscription().onUpdate([item(f.legacyRequest)]);
    await paused.started;
    f.workSubscription().onUpdate([
      item(f.legacyRequest),
      item(f.pilotRequest),
    ]);
    paused.release();
    await until(
      () => f.pilot.getProcessIds().length === 1,
      "the newer feed starts the child",
    );
    await f.runtime.processWorkUpdate([]);
    expect(f.pilot.getProcessIds()).toHaveLength(1);
    expect(f.pilot.ownsThread(f.deliveryThread)).toBe(true);
  } finally {
    await f.dispose();
  }
});

test("a closed owned child releases its conversation from the runtime profile at its epoch", () => {
  const released: string[] = [];
  const profile = strictStub<OwnedRuntimeProfile>("owned profile", {
    agent: "claude",
    close: async (conversationId, epoch) => {
      released.push(`${conversationId}:${epoch}`);
    },
  });
  const closers: Array<(pilot: CodexOwnedPilot) => void> = [];
  const children = new CodexOwnedChildren(
    new ParkedPilotRegistry(),
    () => false,
    (conversationId, _epoch, _profile, onClose) => {
      closers.push(onClose);
      return strictStub<CodexOwnedPilot>("owned child", { conversationId });
    },
  );
  children.acquire("conversation", 3, profile);
  const closed = strictStub<CodexOwnedPilot>("closed child", {
    parkState: {
      parkFailure: undefined,
      resumeGeneration: 0,
      deliverySequence: 0,
    },
  });
  closers[0]?.(closed);
  expect(released).toEqual(["conversation:3"]);
  expect(children.get("conversation", 3)).toBeUndefined();
});

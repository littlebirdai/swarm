import { expect, test } from "bun:test";
import { until } from "../../../../tests/codex-driver-parity/peers.js";
import { fixture, item, pending } from "./codex-owned-pilot-fixture.js";
import {
  MAX_OWNED_CODEX_CHILDREN,
  OWNED_CODEX_CHILD_IDLE_MS,
  ownedChildKey,
} from "./codex-owned-children.js";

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
    f.workSubscription().onUpdate([]);
    await until(() => f.pilot.getProcessIds().length === 0, "the child closes");
    expect(f.pilot.ownsThread(f.deliveryThread)).toBe(false);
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
    await until(() => f.pilot.getProcessIds().length === 0, "the child closes");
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

test("the owned driver refuses a session past the child cap without the legacy driver", async () => {
  const f = fixture("receipt");
  try {
    for (let index = 0; index < MAX_OWNED_CODEX_CHILDREN; index++) {
      const request = {
        ...f.newRequest,
        target: { ...f.newRequest.target, conversationId: `capped-${index}` },
      };
      expect(f.pilot.pilotFor(request)).toBeDefined();
    }
    const overflow = {
      ...f.newRequest,
      target: { ...f.newRequest.target, conversationId: "overflow" },
    };
    expect(f.pilot.pilotFor(overflow)).toBeUndefined();
    expect(await f.driver.start(overflow)).toMatchObject({
      state: "failed-before-effect",
      failure: { code: "OWNED_CODEX_CAPACITY", retryable: true },
    });
    expect(f.actions.some((action) => action.startsWith("legacy-start"))).toBe(
      false,
    );
    expect(f.logs.join("\n")).toContain("refused overflow");
  } finally {
    await f.dispose();
  }
});

test("an idle child is closed and reattaches on the next wake", async () => {
  const f = await started();
  try {
    const active = new Set([ownedChildKey("pilot", 1)]);
    await f.pilot.children.retain(active, new Set(), Date.now());
    expect(f.pilot.getProcessIds()).toHaveLength(1);
    await f.pilot.children.retain(
      active,
      new Set(["pilot"]),
      Date.now() + OWNED_CODEX_CHILD_IDLE_MS + 1,
    );
    expect(f.pilot.getProcessIds()).toHaveLength(1);
    await f.pilot.children.retain(
      active,
      new Set(),
      Date.now() + OWNED_CODEX_CHILD_IDLE_MS + 1,
    );
    expect(f.pilot.getProcessIds()).toHaveLength(0);
    const ready = item(f.pilotRequest, f.ready(f.pilotRequest));
    f.workSubscription().onUpdate([
      { ...ready, resumeGeneration: 1, nextDeliverySequence: 1 },
    ]);
    await until(
      () => f.pilot.getProcessIds().length === 1,
      "the child reattaches",
    );
  } finally {
    await f.dispose();
  }
});

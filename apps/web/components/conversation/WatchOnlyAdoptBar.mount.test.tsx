import { expect, test } from "bun:test";
import { act } from "react";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import {
  canInjectRemoteInput,
  type WatchAdoptPhase,
} from "@codecast/sessions/watch-adopt-state";
import type { OwnedAgent } from "@codecast/agent-clients/executionBinding";
import { webBuilders } from "../../test-helpers/builders";
import { mountWeb } from "../../test-helpers/mountWeb";
import { WatchOnlyAdoptBar } from "./WatchOnlyAdoptBar";

const builders = webBuilders("WatchOnlyAdoptBar.mount.test.tsx");

function button(element: ParentNode, name: string) {
  const match = Array.from(element.querySelectorAll("button")).find(
    (button) => button.textContent?.trim() === name || button.title === name,
  );
  if (!match) throw new Error(`No button named ${name}`);
  return match;
}

async function mount(
  phase: WatchAdoptPhase,
  offeredOwnedAgents: OwnedAgent[] = ["claude"],
) {
  const id = builders.session.build()._id as Id<"conversations">;
  const state = {
    phase,
    adoptEpoch: 1,
    ...(phase === "adopt_failed" && { failureReason: "Agent could not start" }),
  };
  const ui = await mountWeb(<WatchOnlyAdoptBar conversationId={id} />, {
    authenticated: true,
    dispatch: true,
    setup(backend) {
      backend.set(api.sessionAdopt.getAdoptState, {
        _id: id,
        state,
        offeredOwnedAgents,
        canInjectRemoteInput: canInjectRemoteInput(state),
        canDismiss: true,
      });
      backend.mutation(api.dispatch.dispatch, ({ action }) => {
        if (action === "requestAdopt")
          return {
            ok: true,
            state: { phase: "adopt_requested", adoptEpoch: 2 },
          };
        if (action === "dismissAdoptFailure")
          return { ok: true, state: { phase: "observed", adoptEpoch: 1 } };
        throw new Error(`Unexpected adoption action ${action}`);
      });
    },
  });
  return { ...ui, id };
}

test("an observed session advertises only available adopted agents and confirms before the request", async () => {
  const ui = await mount("observed");
  expect(ui.container.textContent).toContain("Watch-only");
  await act(async () => button(ui.container, "Adopt").click());
  expect(ui.backend.mutations).toHaveLength(0);
  await act(async () => button(document, "Confirm adoption").click());
  expect(ui.backend.mutations).toHaveLength(1);
  expect(ui.container.textContent).toContain("Adopting");
});

test("a machine without an owned agent shows only the Watch-only badge", async () => {
  const ui = await mount("observed", []);
  expect(ui.container.textContent).toBe("Watch-only");
  expect(ui.container.querySelector("button")).toBeNull();
});

for (const phase of ["adopt_requested", "adopting"] as const) {
  test(`${phase} does not offer a duplicate action`, async () => {
    const ui = await mount(phase);
    expect(ui.container.querySelector('[role="status"]')?.textContent).toBe(
      "Adopting…",
    );
    expect(ui.container.querySelector("button")).toBeNull();
  });
}

test("failed adoption shows a reason and supports explicit retry", async () => {
  const ui = await mount("adopt_failed");
  expect(ui.container.textContent).toContain("Agent could not start");
  await act(async () => button(ui.container, "Retry").click());
  await act(async () => button(document, "Confirm adoption").click());
  expect(ui.backend.mutations).toHaveLength(1);
});

test("failed adoption can be dismissed in one press", async () => {
  const ui = await mount("adopt_failed");
  await act(async () => button(ui.container, "Dismiss").click());
  expect(ui.backend.mutations).toHaveLength(1);
});

test("an owned session hides the bar", async () => {
  const ui = await mount("owned");
  expect(ui.container.textContent).toBe("");
});

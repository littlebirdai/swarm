import { api } from "@codecast/convex/convex/_generated/api";
import { expect, test } from "bun:test";
import { act } from "react";
import { flushSyncPublishes } from "../../store/syncTransaction";
import { mountWeb } from "../../test-helpers/mountWeb";
import { useSteerBatonLease } from "../use-steer-baton-lease";

const CONVERSATION = "s".repeat(32);
const VIEWER = "v".repeat(32);
const OTHER = "o".repeat(32);

function Lease() {
  useSteerBatonLease(CONVERSATION, VIEWER);
  return null;
}

async function mountHolding(holder: string) {
  const ui = await mountWeb(<Lease />, {
    setup: (backend) => {
      backend.mutation(api.steerBaton.release, { status: "released" });
    },
  });
  await act(async () => {
    ui.store.getState().syncTable("fencedSteerClaims", [
      {
        _id: CONVERSATION,
        viewer: VIEWER,
        holder: { id: holder, name: "Ana" },
        baton_token: 4,
      } as any,
    ]);
    flushSyncPublishes();
  });
  return ui;
}

test("leaving a session whose baton the viewer holds releases it", async () => {
  const ui = await mountHolding(VIEWER);
  await ui.rerender(null);
  expect(ui.backend.mutations).toEqual([
    {
      name: "steerBaton:release",
      args: { conversation_id: CONVERSATION, token: 4 },
    },
  ]);
  await ui.close();
});

test("leaving a session another person drives releases nothing", async () => {
  const ui = await mountHolding(OTHER);
  await ui.rerender(null);
  expect(ui.backend.mutations).toEqual([]);
  await ui.close();
});

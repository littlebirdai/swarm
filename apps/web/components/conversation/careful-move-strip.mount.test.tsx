import { expect, test } from "bun:test";
import { act } from "react";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { webBuilders } from "../../test-helpers/builders";
import { mountWeb } from "../../test-helpers/mountWeb";
import { DeviceMoveStatusStrip } from "./sessionChrome";

const builders = webBuilders("careful-move-strip.mount.test.tsx");
const failedMove = { move_id: "move-1", revision: 4 };

type Status = "waiting_idle" | "transferring" | "failed" | "done";

function option(conversationId: Id<"conversations">, status: Status) {
  return {
    _id: conversationId,
    epoch: 7,
    sourceLabel: "Laptop",
    offlineAfter: Date.now() + 600_000,
    requestedDestination: "Studio",
    requestedDeviceId: "studio",
    progress: null,
    status,
    failure: status === "failed" ? "The files did not copy" : null,
    destinations: [{ id: "studio", label: "Studio" }],
    ...(status === "failed" ? { failedMove } : { moveId: "move-1" }),
    ...(status === "done" ? { doneUntil: Date.now() + 30_000 } : {}),
  };
}

async function mount(status: Status) {
  const conversationId = builders.session.build()._id as Id<"conversations">;
  const calls: { action: string; args: unknown }[] = [];
  const ui = await mountWeb(
    <DeviceMoveStatusStrip conversationId={conversationId} />,
    {
      authenticated: true,
      dispatch: true,
      setup(backend, store) {
        store.syncTable("conversations", [
          { _id: conversationId, execution_protocol_state: "fenced" },
        ]);
        backend.set(api.edgeRunLease.forcedMoveOptions, [
          option(conversationId, status),
        ]);
        backend.mutation(api.dispatch.dispatch, ({ action, args }) => {
          calls.push({ action, args });
          return action === "cancelSessionMove" ? true : "move-1";
        });
      },
    },
  );
  return { ...ui, conversationId, calls };
}

function button(root: ParentNode, name: string) {
  const match = [...root.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === name,
  );
  if (!match) throw new Error(`Missing button ${name}`);
  return match;
}

test("a move that waits for the turn says so, and the owner cancels it at once", async () => {
  const ui = await mount("waiting_idle");
  expect(ui.container.textContent).toContain(
    "Moving to Studio · waiting for the current turn to end",
  );
  expect(ui.container.textContent).not.toContain("requested");
  await act(async () => button(ui.container, "Cancel").click());
  expect(ui.container.textContent).not.toContain("Moving to Studio");
  expect(ui.calls).toEqual([
    { action: "cancelSessionMove", args: [ui.conversationId, "move-1"] },
  ]);
});

test("a move that copies the files names the step and cannot be cancelled", async () => {
  const ui = await mount("transferring");
  expect(ui.container.textContent).toContain(
    "Moving to Studio · copying work and transcript",
  );
  expect(
    [...ui.container.querySelectorAll("button")].map((b) => b.textContent),
  ).not.toContain("Cancel");
});

test("a failed move shows why, and trying again resumes it on the same computer", async () => {
  const ui = await mount("failed");
  expect(ui.container.textContent).toContain(
    "Move to Studio failed · The files did not copy",
  );
  await act(async () => button(ui.container, "Try again").click());
  expect(ui.container.textContent).toContain("Moving to Studio · handing off");
  expect(ui.calls).toEqual([
    {
      action: "chooseSessionMoveDestination",
      args: [ui.conversationId, 7, "studio", failedMove],
    },
  ]);
});

test("a finished move says where the session runs now", async () => {
  const ui = await mount("done");
  expect(ui.container.textContent).toContain("Now running on Studio");
  expect(ui.calls).toEqual([]);
});

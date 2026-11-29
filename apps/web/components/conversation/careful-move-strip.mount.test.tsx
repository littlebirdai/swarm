import { expect, test } from "bun:test";
import { act, type ReactNode } from "react";
import { ConvexProviderWithAuth, useConvex } from "convex/react";
import { ConvexError } from "convex/values";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { webBuilders } from "../../test-helpers/builders";
import { mountWeb } from "../../test-helpers/mountWeb";
import {
  MOVE_ECHO_GRACE_MS,
  requestSessionMove,
} from "../../lib/session-commands";
import { flushSyncPublishes } from "../../store/syncTransaction";
import { useInboxStore } from "../../store/inboxStore";
import { pending } from "../../test-helpers/testConvex";
import { DeviceMoveStatusStrip } from "./sessionChrome";

const builders = webBuilders("careful-move-strip.mount.test.tsx");
const failedMove = { move_id: "move-1", revision: 4 };
const studio = { device_id: "studio", is_remote: false, label: "Studio" };

type Status = "waiting_idle" | "transferring" | "failed" | "done";
type Answer = (action: string) => unknown;

function option(conversationId: Id<"conversations">, status: Status) {
  return {
    _id: conversationId,
    epoch: 7,
    sourceLabel: "Laptop",
    offlineAfter: Date.now() + 600_000,
    requestedDestination: "Studio",
    requestedDeviceId: "studio",
    progress: status === "failed" ? ("failed" as const) : null,
    status,
    failure: status === "failed" ? "The files did not copy" : null,
    destinations: [],
    moveId: "move-1",
    ...(status === "failed" ? { failedMove } : {}),
    ...(status === "done"
      ? { doneAt: Date.now() - 1_000, doneUntil: Date.now() + 29_000 }
      : {}),
  };
}

function refusal(message: string) {
  const error = new ConvexError(message);
  error.message = `[Request ID: fake] Server Error\nUncaught ConvexError: ${message}`;
  return error;
}

async function fetchAccessToken() {
  const claims = Buffer.from(JSON.stringify({ iat: 1, exp: 3601 })).toString(
    "base64url",
  );
  return "eyJhbGciOiJIUzI1NiJ9." + claims + ".test";
}

function Identity({
  authenticated,
  children,
}: {
  authenticated: boolean;
  children: ReactNode;
}) {
  const client = useConvex();
  return (
    <ConvexProviderWithAuth
      client={client}
      useAuth={() => ({
        isAuthenticated: authenticated,
        isLoading: false,
        fetchAccessToken,
      })}
    >
      {children}
    </ConvexProviderWithAuth>
  );
}

type Seed = (conversationId: Id<"conversations">) => void;

async function mount(
  status: Status | null | typeof pending,
  answer: Answer = () => true,
  seed?: Seed,
) {
  const conversationId = builders.session.build()._id as Id<"conversations">;
  const calls: { action: string; args: unknown[] }[] = [];
  const refused = answer("probe") instanceof Error;
  const strip = (authenticated: boolean) => (
    <Identity authenticated={authenticated}>
      <DeviceMoveStatusStrip conversationId={conversationId} />
    </Identity>
  );
  const ui = await mountWeb(strip(true), {
    authenticated: true,
    dispatch: true,
    expectedConsoleErrors: refused
      ? [
          /\[CONVEX M\(dispatch:dispatch\)\].*/,
          /\[sync\] dispatch failed after retries: .*/,
        ]
      : undefined,
    setup(backend, store) {
      store.syncTable("conversations", [
        { _id: conversationId, execution_protocol_state: "fenced" },
      ]);
      seed?.(conversationId);
      backend.set(
        api.edgeRunLease.forcedMoveOptions,
        status === pending
          ? pending
          : status
            ? [option(conversationId, status)]
            : [],
      );
      backend.mutation(api.dispatch.dispatch, ({ action, args }) => {
        calls.push({ action, args });
        return answer(action);
      });
      backend.set(api.sessionCommands.forConversation, []);
      backend.set(api.sessionMigrations.listBatches, []);
    },
  });
  const show = (next: Status | null) =>
    act(async () =>
      ui.backend.set(
        api.edgeRunLease.forcedMoveOptions,
        next ? [option(conversationId, next)] : [],
      ),
    );
  const openCommandFeeds = async () => {
    let open = 0;
    await act(async () =>
      ui.backend.set(api.sessionCommands.forConversation, () => {
        open += 1;
        return [];
      }),
    );
    return open;
  };
  const authenticate = (authenticated: boolean) =>
    ui.rerender(strip(authenticated));
  return {
    ...ui,
    conversationId,
    calls,
    show,
    openCommandFeeds,
    authenticate,
  };
}

function button(root: ParentNode, name: string) {
  const match = [...root.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === name,
  );
  if (!match) throw new Error(`Missing button ${name}`);
  return match;
}

async function press(root: ParentNode, name: string) {
  await act(async () => button(root, name).click());
  await act(async () => flushSyncPublishes());
}

const names = (root: ParentNode) =>
  [...root.querySelectorAll("button")].map((b) => b.textContent?.trim());

test("a move that waits for the turn says so, and the owner cancels it at once", async () => {
  const ui = await mount("waiting_idle");
  expect(ui.container.textContent).toContain(
    "Moving to Studio · waiting for the current turn to end",
  );
  expect(ui.container.textContent).not.toContain("requested");
  await press(ui.container, "Cancel");
  expect(ui.container.textContent).not.toContain("Moving to Studio");
  expect(ui.calls).toEqual([
    {
      action: "cancelSessionMove",
      args: [expect.any(String), ui.conversationId, "move-1"],
    },
  ]);
});

test.each([
  [
    "refused",
    (): unknown => refusal("Only the session owner can cancel its move"),
  ],
  ["answered no", (): unknown => false],
] as const)(
  "a cancel the server %s brings the move back with the reason",
  async (_name, answer) => {
    const ui = await mount("waiting_idle", (action) =>
      action === "cancelSessionMove" || action === "probe" ? answer() : true,
    );
    await press(ui.container, "Cancel");
    expect(ui.container.textContent).toContain(
      "Moving to Studio · waiting for the current turn to end ·",
    );
    expect(ui.container.textContent).toMatch(
      /Only the session owner can cancel its move|the move goes on/,
    );
    expect(names(ui.container)).not.toContain("Cancel");
  },
);

test("a move that copies the files names the step and cannot be cancelled", async () => {
  const ui = await mount("transferring");
  expect(ui.container.textContent).toContain(
    "Moving to Studio · copying work and transcript",
  );
  expect(names(ui.container)).not.toContain("Cancel");
});

test("a failed move shows why, and trying again resumes it on the same computer", async () => {
  const ui = await mount("failed", () => "move-1");
  expect(ui.container.textContent).toContain(
    "Move to Studio failed · The files did not copy",
  );
  await press(ui.container, "Try again");
  expect(ui.container.textContent).toContain("Moving to Studio · trying again");
  expect(ui.calls).toEqual([
    {
      action: "chooseSessionMoveDestination",
      args: [expect.any(String), ui.conversationId, 7, "studio", failedMove],
    },
  ]);
});

test("a refused retry shows the failure again with its reason", async () => {
  const ui = await mount("failed", () =>
    refusal("The failed move changed before the owner's choice"),
  );
  await press(ui.container, "Try again");
  expect(ui.container.textContent).toContain(
    "Move to Studio failed · The files did not copy · The failed move changed before the owner's choice",
  );
});

test("a move started from the session clears its strip when the owner cancels it", async () => {
  const ui = await mount(null, (action) =>
    action === "moveSessionToDevice" ? { ok: true, move_id: "move-1" } : true,
  );
  await act(async () => {
    await requestSessionMove(ui.conversationId, studio);
  });
  await ui.show("waiting_idle");
  expect(
    Object.values(ui.store.getState().sessionCommands).some(
      (row) => row.kind === "move",
    ),
  ).toBe(false);
  await press(ui.container, "Cancel");
  await ui.show(null);
  expect(ui.container.textContent).toBe("");
});

test("a finished move says where the session runs now", async () => {
  const ui = await mount("done");
  expect(ui.container.textContent).toContain("Now running on Studio");
  expect(ui.calls).toEqual([]);
});

test("an earlier move's receipt does not answer for a new move to another computer", async () => {
  const ui = await mount("done", (action) =>
    action === "moveSessionToDevice" ? { ok: true, move_id: "move-2" } : true,
  );
  await act(async () => {
    await requestSessionMove(ui.conversationId, {
      device_id: "laptop",
      is_remote: false,
      label: "Laptop",
    });
  });
  const gesture = Object.values(ui.store.getState().sessionCommands).find(
    (row) => row.kind === "move",
  );
  expect(gesture?.confirmed_at).toBeUndefined();
  expect(ui.container.textContent).not.toContain("Now running on Studio");
});

test("a failed normal move shows its failure once, with the retry and the forced choices", async () => {
  const ui = await mount("failed");
  await ui.show("failed");
  await act(async () =>
    ui.backend.set(api.edgeRunLease.forcedMoveOptions, [
      {
        ...option(ui.conversationId, "failed"),
        destinations: [{ id: "backup", label: "Backup" }],
      },
    ]),
  );
  const text = ui.container.textContent ?? "";
  expect(text.split("Move to Studio failed").length - 1).toBe(1);
  expect(names(ui.container)).toEqual(
    expect.arrayContaining(["Try again", "Choose a computer"]),
  );
});

test("a retry that fails again shows the new failure and offers to try again", async () => {
  const ui = await mount("failed", () => "move-1");
  await press(ui.container, "Try again");
  await act(async () =>
    ui.backend.set(api.edgeRunLease.forcedMoveOptions, [
      {
        ...option(ui.conversationId, "failed"),
        failure: "The files did not finish moving",
        failedMove: { ...failedMove, revision: 6 },
      },
    ]),
  );
  expect(ui.container.textContent).toContain(
    "Move to Studio failed · The files did not finish moving",
  );
  expect(names(ui.container)).toContain("Try again");
});

test("a cancel still in flight hides the move only while it waits for the turn", async () => {
  const ui = await mount("waiting_idle", (action) =>
    action === "cancelSessionMove" ? new Promise(() => {}) : true,
  );
  await press(ui.container, "Cancel");
  expect(ui.container.textContent).not.toContain("Moving to Studio");
  await ui.show("transferring");
  expect(ui.container.textContent).toContain(
    "Moving to Studio · copying work and transcript",
  );
});

test("a refused move to another computer gives way to the finished move", async () => {
  const ui = await mount(null, (action) =>
    action === "moveSessionToDevice" || action === "probe"
      ? refusal("The session is already moving")
      : true,
  );
  await act(async () => {
    await requestSessionMove(ui.conversationId, {
      device_id: "laptop",
      is_remote: false,
      label: "Laptop",
    }).catch(() => {});
  });
  await act(async () => flushSyncPublishes());
  await act(async () =>
    ui.backend.set(api.edgeRunLease.forcedMoveOptions, [
      { ...option(ui.conversationId, "done"), doneAt: Date.now() + 1 },
    ]),
  );
  expect(ui.container.textContent).toContain("Now running on Studio");
  expect(
    Object.values(ui.store.getState().sessionCommands).filter(
      (row) => row.kind === "move",
    ),
  ).toEqual([]);
});

const recorded = (moveId: string) => (action: string) =>
  action === "moveSessionToDevice"
    ? { ok: true, command_id: null, move_id: moveId }
    : true;

async function requestMove(
  ui: Awaited<ReturnType<typeof mount>>,
  target = studio,
) {
  await act(async () => {
    await requestSessionMove(ui.conversationId, target);
  });
  await act(async () => flushSyncPublishes());
}

const moveGestures = (ui: Awaited<ReturnType<typeof mount>>) =>
  Object.values(ui.store.getState().sessionCommands).filter(
    (row) => row.kind === "move",
  );

test("a recorded move shows that it is moving until the options name it", async () => {
  const ui = await mount(null, recorded("move-1"));
  await requestMove(ui);
  expect(ui.container.textContent).toContain("Moving session to Studio…");
  expect(moveGestures(ui)).toEqual([
    expect.objectContaining({ move_id: "move-1" }),
  ]);
  expect(await ui.openCommandFeeds()).toBe(0);
});

test("the options naming the recorded move take over the strip", async () => {
  const ui = await mount(null, recorded("move-1"));
  await requestMove(ui);
  await ui.show("transferring");
  expect(ui.container.textContent).toContain(
    "Moving to Studio · copying work and transcript",
  );
  expect(ui.container.textContent).not.toContain("Moving session to");
  expect(moveGestures(ui)).toEqual([]);
});

test("a finished move confirms its own gesture across a few seconds of clock skew", async () => {
  const ui = await mount(null, recorded("move-1"));
  await requestMove(ui);
  await act(async () =>
    ui.backend.set(api.edgeRunLease.forcedMoveOptions, [
      { ...option(ui.conversationId, "done"), doneAt: Date.now() - 5_000 },
    ]),
  );
  expect(moveGestures(ui)[0]?.confirmed_at).toBeNumber();
  expect(ui.container.textContent).toContain("Now running on Studio");
});

test("a recorded move that the options never name retires after the echo grace", async () => {
  const ui = await mount(null, recorded("move-1"));
  await requestMove(ui);
  const [gesture] = moveGestures(ui);
  await act(async () =>
    ui.store.getState().syncRecord("sessionCommands", gesture!._id, {
      ...gesture!,
      executed_at: Date.now() - MOVE_ECHO_GRACE_MS - 1_000,
    }),
  );
  await act(async () => flushSyncPublishes());
  expect(moveGestures(ui)).toEqual([]);
  expect(ui.container.textContent).toBe("");
});

test("a new move after a finished one says where it is going", async () => {
  const ui = await mount("done", recorded("move-2"));
  await requestMove(ui, {
    device_id: "laptop",
    is_remote: false,
    label: "Laptop",
  });
  expect(ui.container.textContent).toContain("Moving session to Laptop…");
  expect(ui.container.textContent).not.toContain("Now running on Studio");
});

test("a recorded move whose options arrive after mount is not judged by the cached options", async () => {
  const ui = await mount(pending, recorded("move-1"), (conversationId) => {
    const store = useInboxStore.getState();
    store.syncTable("forcedMoveOptions", [
      { ...option(conversationId, "done"), moveId: "move-0" },
    ]);
    store.syncRecord("sessionCommands", "cached-move", {
      _id: "cached-move",
      kind: "move",
      command: "resume_session",
      conversation_id: conversationId,
      to_device_id: "laptop",
      to_label: "Laptop",
      to_remote: false,
      requested_at: Date.now() - MOVE_ECHO_GRACE_MS - 6_000,
      executed_at: Date.now() - MOVE_ECHO_GRACE_MS - 5_000,
      result: "recorded",
      error: null,
      move_id: "move-1",
    });
  });
  expect(ui.container.textContent).toContain("Moving session to Laptop…");
  expect(ui.container.textContent).not.toContain("Studio");
  await act(async () =>
    ui.backend.set(api.edgeRunLease.forcedMoveOptions, [
      {
        ...option(ui.conversationId, "done"),
        requestedDestination: "Laptop",
        requestedDeviceId: "laptop",
      },
    ]),
  );
  await act(async () => flushSyncPublishes());
  expect(moveGestures(ui)).toEqual([
    expect.objectContaining({
      _id: "cached-move",
      confirmed_at: expect.any(Number),
    }),
  ]);
  expect(ui.container.textContent).toContain("Now running on Laptop");
  expect(ui.container.textContent).not.toContain("Studio");
});

test("a recorded move is not retired while the server identity is lost", async () => {
  const ui = await mount(null, recorded("move-1"));
  await requestMove(ui);
  await ui.authenticate(false);
  await act(async () => ui.backend.set(api.edgeRunLease.forcedMoveOptions, []));
  const [gesture] = moveGestures(ui);
  await act(async () =>
    ui.store.getState().syncRecord("sessionCommands", gesture!._id, {
      ...gesture!,
      executed_at: Date.now() - MOVE_ECHO_GRACE_MS - 1_000,
    }),
  );
  await act(async () => flushSyncPublishes());
  expect(moveGestures(ui)).toEqual([
    expect.objectContaining({ move_id: "move-1" }),
  ]);
  expect(ui.container.textContent).toContain("Moving session to Studio…");
  await ui.authenticate(true);
  await act(async () => flushSyncPublishes());
  expect(moveGestures(ui)).toEqual([
    expect.objectContaining({ move_id: "move-1" }),
  ]);
  expect(ui.container.textContent).toContain("Moving session to Studio…");
  await act(async () =>
    ui.backend.set(api.edgeRunLease.forcedMoveOptions, [
      option(ui.conversationId, "done"),
    ]),
  );
  await act(async () => flushSyncPublishes());
  expect(moveGestures(ui)).toEqual([
    expect.objectContaining({
      move_id: "move-1",
      confirmed_at: expect.any(Number),
    }),
  ]);
});

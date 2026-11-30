import { expect, spyOn, test } from "bun:test";
import {
  act,
  Profiler,
  StrictMode,
  useLayoutEffect,
  type ReactNode,
} from "react";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { ConvexProviderWithAuth, useConvex } from "convex/react";
import { getFunctionName } from "convex/server";
import { mountWeb } from "../../test-helpers/mountWeb";
import { pending } from "../../test-helpers/testConvex";
import {
  useLateJoinSummary,
  useLateJoinSummaryController,
  type LateJoinSummary,
} from "../use-late-join-summary";

const conversationId = "j".repeat(32) as Id<"conversations">;
const anchorMsgId = "m".repeat(32) as Id<"messages">;
const decisionId = "d".repeat(32) as Id<"session_decisions">;

const populatedSummary: LateJoinSummary = {
  anchor: {
    message_id: anchorMsgId,
    offset: 0.2,
    timestamp: 1_000,
    changed_at: 1_500,
  },
  new_turns: 3,
  turns_truncated: false,
  changed_files: [
    { path: "apps/web/components/conversation-view.tsx", count: 2 },
    { path: "apps/server/convex/lateJoinSummary.ts", count: 1 },
  ],
  changed_files_total: 2,
  changed_files_truncated: false,
  decisions: [
    {
      _id: decisionId,
      short_id: "sd-42",
      title: "Keep summary behind flag?",
      state: "pending",
    },
  ],
  decisions_total: 1,
  decisions_truncated: false,
  can_open_decisions: true,
  open_prompt: {
    kind: "permission",
    source: "pending_permission",
    label: "Run unit tests",
    tool_name: "Bash",
    created_at: 5_000,
  },
};

function HookProbe({
  convId,
  enabled,
}: {
  convId: Id<"conversations">;
  enabled: boolean;
}) {
  const summary = useLateJoinSummary(convId, enabled);
  return (
    <div data-cc-hook-probe>
      {summary ? summary.anchor.message_id : summary === null ? "null" : "wait"}
    </div>
  );
}

function countLateJoinQueries(spy: ReturnType<typeof spyOn>) {
  return spy.mock.calls.filter(
    (call: unknown[]) =>
      getFunctionName(call[0] as any) === "lateJoinSummary:get",
  ).length;
}

test("survives StrictMode double mount, enabled flicker, aborts cleanly on disable or unmount, and retries once", async () => {
  let querySpy!: ReturnType<typeof spyOn>;

  const strictUi = await mountWeb(
    <StrictMode>
      <HookProbe convId={conversationId} enabled />
    </StrictMode>,
    {
      authenticated: true,
      dispatch: true,
      setup(backend) {
        querySpy = spyOn(backend.client, "query");
        backend.set(api.lateJoinSummary.get, pending);
      },
    },
  );
  expect(countLateJoinQueries(querySpy)).toBe(1);

  await strictUi.rerender(
    <StrictMode>
      <HookProbe convId={conversationId} enabled={false} />
    </StrictMode>,
  );
  await strictUi.rerender(
    <StrictMode>
      <HookProbe convId={conversationId} enabled />
    </StrictMode>,
  );
  expect(countLateJoinQueries(querySpy)).toBe(1);

  await act(async () => {
    strictUi.backend.set(api.lateJoinSummary.get, populatedSummary);
  });
  expect(
    strictUi.container.querySelector("[data-cc-hook-probe]")?.textContent,
  ).toBe(anchorMsgId);
  await strictUi.close();

  let abortSettleRenders = 0;
  let abortSettleSpy!: ReturnType<typeof spyOn>;
  const abortSettleUi = await mountWeb(
    <Profiler
      id="abort-settle"
      onRender={() => {
        abortSettleRenders += 1;
      }}
    >
      <HookProbe convId={conversationId} enabled />
    </Profiler>,
    {
      authenticated: true,
      dispatch: true,
      setup(backend) {
        abortSettleSpy = spyOn(backend.client, "query");
        backend.set(api.lateJoinSummary.get, pending);
      },
    },
  );
  await abortSettleUi.rerender(
    <Profiler
      id="abort-settle"
      onRender={() => {
        abortSettleRenders += 1;
      }}
    >
      <HookProbe convId={conversationId} enabled={false} />
    </Profiler>,
  );
  const rendersAfterDisable = abortSettleRenders;
  await act(async () => {
    abortSettleUi.backend.set(api.lateJoinSummary.get, populatedSummary);
  });
  expect(abortSettleRenders).toBe(rendersAfterDisable);
  await abortSettleUi.rerender(
    <Profiler
      id="abort-settle"
      onRender={() => {
        abortSettleRenders += 1;
      }}
    >
      <HookProbe convId={conversationId} enabled />
    </Profiler>,
  );
  expect(countLateJoinQueries(abortSettleSpy)).toBe(2);
  expect(
    abortSettleUi.container.querySelector("[data-cc-hook-probe]")?.textContent,
  ).toBe(anchorMsgId);
  await abortSettleUi.close();

  let abortRejectRenders = 0;
  let abortRejectSpy!: ReturnType<typeof spyOn>;
  const abortRejectUi = await mountWeb(
    <Profiler
      id="abort-reject"
      onRender={() => {
        abortRejectRenders += 1;
      }}
    >
      <HookProbe convId={conversationId} enabled />
    </Profiler>,
    {
      authenticated: true,
      dispatch: true,
      setup(backend) {
        abortRejectSpy = spyOn(backend.client, "query");
        backend.set(api.lateJoinSummary.get, pending);
      },
    },
  );
  await abortRejectUi.rerender(
    <Profiler
      id="abort-reject"
      onRender={() => {
        abortRejectRenders += 1;
      }}
    >
      <HookProbe convId={conversationId} enabled={false} />
    </Profiler>,
  );
  const rendersBeforeReject = abortRejectRenders;
  await act(async () => {
    abortRejectUi.backend.set(
      api.lateJoinSummary.get,
      () => new Error("late rejection"),
    );
  });
  expect(abortRejectRenders).toBe(rendersBeforeReject);
  expect(countLateJoinQueries(abortRejectSpy)).toBe(1);
  await abortRejectUi.close();

  let attempt = 0;
  const retryUi = await mountWeb(
    <HookProbe convId={conversationId} enabled />,
    {
      authenticated: true,
      dispatch: true,
      setup(backend) {
        backend.set(api.lateJoinSummary.get, () => {
          attempt += 1;
          if (attempt === 1) return new Error("transient outage");
          return populatedSummary;
        });
      },
    },
  );
  expect(
    retryUi.backend.queryRequests.filter(
      (q) => q.name === "lateJoinSummary:get",
    ),
  ).toHaveLength(2);
  expect(
    retryUi.container.querySelector("[data-cc-hook-probe]")?.textContent,
  ).toBe(anchorMsgId);
  await retryUi.close();

  const failUi = await mountWeb(<HookProbe convId={conversationId} enabled />, {
    authenticated: true,
    dispatch: true,
    setup(backend) {
      backend.set(
        api.lateJoinSummary.get,
        () => new Error("persistent outage"),
      );
    },
  });
  expect(
    failUi.backend.queryRequests.filter(
      (q) => q.name === "lateJoinSummary:get",
    ),
  ).toHaveLength(2);
  expect(
    failUi.container.querySelector("[data-cc-hook-probe]")?.textContent,
  ).toBe("wait");
  await failUi.close();
});

const otherId = "k".repeat(32) as Id<"conversations">;
const thirdId = "p".repeat(32) as Id<"conversations">;
const userId = "u".repeat(32) as Id<"users">;
const noIds: ReadonlySet<string> = new Set();
const noop = () => {};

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

const lateJoinAsks = (ui: Awaited<ReturnType<typeof mountWeb>>) =>
  ui.backend.queryRequests.filter((q) => q.name === "lateJoinSummary:get")
    .length;

test("waits for server auth, then asks exactly once", async () => {
  const view = (authenticated: boolean) => (
    <Identity authenticated={authenticated}>
      <HookProbe convId={conversationId} enabled />
    </Identity>
  );
  const ui = await mountWeb(view(false), {
    setup(backend) {
      backend.set(api.lateJoinSummary.get, populatedSummary);
    },
  });
  expect(lateJoinAsks(ui)).toBe(0);
  await ui.rerender(view(true));
  await ui.rerender(view(true));
  expect(lateJoinAsks(ui)).toBe(1);
  expect(ui.container.querySelector("[data-cc-hook-probe]")?.textContent).toBe(
    anchorMsgId,
  );
  await ui.close();
});

test("a settled summary stays on screen through an auth blip and is not asked again", async () => {
  const view = (authenticated: boolean) => (
    <Identity authenticated={authenticated}>
      <HookProbe convId={conversationId} enabled />
    </Identity>
  );
  const ui = await mountWeb(view(true), {
    setup(backend) {
      backend.set(api.lateJoinSummary.get, populatedSummary);
    },
  });
  const probe = () =>
    ui.container.querySelector("[data-cc-hook-probe]")?.textContent;
  expect(probe()).toBe(anchorMsgId);
  await ui.rerender(view(false));
  expect(probe()).toBe(anchorMsgId);
  await ui.rerender(view(true));
  expect(probe()).toBe(anchorMsgId);
  expect(lateJoinAsks(ui)).toBe(1);
  await ui.close();
});

function ControllerProbe({
  convId,
  latest,
  noteRef,
}: {
  convId: Id<"conversations">;
  latest: number;
  noteRef?: { current: ((atBottom: boolean) => void) | null };
}) {
  const lateJoin = useLateJoinSummaryController({
    conversationId: convId,
    visitKey: convId,
    guest: false,
    newSessionPage: false,
    pendingPermissions: undefined,
    loadedMessageIds: noIds,
    scrollToMessageById: noop,
    latestMessageAt: latest,
    setJumpPending: noop,
    setUserScrolled: noop,
    setGuestStayAtTop: noop,
    jumpDirectionRef: { current: null },
    paginationCooldownRef: { current: 0 },
    scrollToEdgeRef: { current: noop },
    containerRef: { current: null },
  });
  const { noteScrollPosition } = lateJoin;
  useLayoutEffect(() => {
    if (noteRef)
      noteRef.current = (atBottom) =>
        noteScrollPosition(atBottom, false, true, false);
  }, [noteRef, noteScrollPosition]);
  return (
    <div data-cc-hook-probe>{lateJoin.visible ? "visible" : "hidden"}</div>
  );
}

const anchorRow = (
  id: Id<"conversations">,
  timestamp: number,
  changedAt = 1_500,
) => ({
  _id: id,
  user_id: userId,
  message_id: anchorMsgId,
  offset: 0.2,
  changed_at: changedAt,
  timestamp,
});

test("a warm switch asks only where a saved anchor sits behind the latest message", async () => {
  const ui = await mountWeb(
    <ControllerProbe convId={conversationId} latest={10_000} />,
    {
      authenticated: true,
      setup(backend, store) {
        store.syncRecord(
          "sessionReadAnchors",
          conversationId,
          anchorRow(conversationId, 1_000),
        );
        store.syncRecord(
          "sessionReadAnchors",
          thirdId,
          anchorRow(thirdId, 10_000),
        );
        backend.set(api.lateJoinSummary.get, populatedSummary);
      },
    },
  );
  expect(lateJoinAsks(ui)).toBe(1);
  await ui.rerender(<ControllerProbe convId={otherId} latest={10_000} />);
  await ui.rerender(<ControllerProbe convId={thirdId} latest={10_000} />);
  expect(lateJoinAsks(ui)).toBe(1);
  await act(async () => {
    ui.store
      .getState()
      .syncRecord(
        "sessionReadAnchors",
        otherId,
        anchorRow(otherId, 1_000, Date.now() + 60_000),
      );
  });
  await ui.rerender(<ControllerProbe convId={otherId} latest={10_000} />);
  expect(lateJoinAsks(ui)).toBe(1);
  await ui.close();
});

test("a switch back to a conversation left at the bottom asks nothing until a newer message lands", async () => {
  const noteRef: { current: ((atBottom: boolean) => void) | null } = {
    current: null,
  };
  const ui = await mountWeb(
    <ControllerProbe
      convId={conversationId}
      latest={10_000}
      noteRef={noteRef}
    />,
    {
      authenticated: true,
      setup(backend, store) {
        store.syncRecord(
          "sessionReadAnchors",
          conversationId,
          anchorRow(conversationId, 1_000),
        );
        backend.set(api.lateJoinSummary.get, populatedSummary);
      },
    },
  );
  expect(lateJoinAsks(ui)).toBe(1);
  await act(async () => noteRef.current?.(true));
  await ui.rerender(<ControllerProbe convId={otherId} latest={10_000} />);
  await ui.rerender(
    <ControllerProbe
      convId={conversationId}
      latest={10_000}
      noteRef={noteRef}
    />,
  );
  expect(lateJoinAsks(ui)).toBe(1);
  await ui.rerender(<ControllerProbe convId={otherId} latest={10_000} />);
  await ui.rerender(
    <ControllerProbe convId={conversationId} latest={12_000} />,
  );
  expect(lateJoinAsks(ui)).toBe(2);
  await ui.close();
});

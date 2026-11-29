import { expect, test } from "bun:test";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import type { FunctionReturnType } from "convex/server";
import { act } from "react";
import { flushSyncPublishes } from "../../store/syncTransaction";
import { mountWeb } from "../../test-helpers/mountWeb";
import { pending } from "../../test-helpers/testConvex";
import {
  accessRequestState,
  useParticipantRequest,
  type AccessRequestState,
} from "../use-participants";

type Row = FunctionReturnType<typeof api.participants.requests>[number];

const CONVERSATION = "j57accessrequeststate00000000000";
const row: Row = {
  participant_id: "participant-state" as Id<"session_participants">,
  user_id: "requester" as Id<"users">,
  name: "Robin",
  image: undefined,
  rung: "view",
  requested_rung: "drive",
  requested_at: 500,
  updated_at: 500,
};

async function mount(cached: Row[] | null) {
  const states: AccessRequestState["kind"][] = [];
  function Probe() {
    const feed = useParticipantRequest(CONVERSATION, row.participant_id);
    states.push(accessRequestState(feed.request, feed.ready, 500).kind);
    return null;
  }
  const ui = await mountWeb(<Probe />, {
    authenticated: true,
    setup(backend, store) {
      backend.set(api.participants.requests, pending);
      if (cached) {
        store.syncTable(
          "participantRequests",
          cached.map((r) => ({
            ...r,
            _id: r.participant_id,
            conversation_id: CONVERSATION,
          })),
        );
        flushSyncPublishes();
      }
    },
  });
  return { ...ui, states };
}

test("a cold cache shows loading until the list answers, then no open request", async () => {
  const ui = await mount(null);
  expect(ui.states.at(-1)).toBe("loading");
  expect(ui.states).not.toContain("none");
  await act(() => ui.backend.set(api.participants.requests, []));
  await act(async () => flushSyncPublishes());
  expect(ui.states.at(-1)).toBe("none");
});

test("a cached open request paints at once, before the list answers", async () => {
  const ui = await mount([row]);
  expect(ui.states[0]).toBe("open");
  expect(ui.states).not.toContain("loading");
});

test("a cached answered request paints as no open request without loading", () => {
  expect(
    accessRequestState(
      { ...row, requested_rung: null, _id: "p", conversation_id: "c" },
      false,
      500,
    ).kind,
  ).toBe("none");
  expect(
    accessRequestState(
      { ...row, requested_at: 900, _id: "p", conversation_id: "c" },
      true,
      500,
    ).kind,
  ).toBe("none");
});

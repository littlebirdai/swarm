import { expect, test } from "bun:test";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import type { FunctionReturnType } from "convex/server";
import { act } from "react";
import { CollabRequestBanner } from "../collab-composer";
import { useInboxStore } from "../../store/inboxStore";
import { claimState } from "../../test-helpers/live-composer-fixture";
import {
  button,
  createComposerMount,
} from "../../test-helpers/composer-control-fixture";
import { mountWeb } from "../../test-helpers/mountWeb";

const mountComposer = createComposerMount(mountWeb);

type ParticipantRow = FunctionReturnType<
  typeof api.participants.requests
>[number];

test("Revoke on a participant paints immediately and accepts the server echo", async () => {
  const row = claimState();
  const participant: ParticipantRow = {
    participant_id: "participant" as Id<"session_participants">,
    user_id: row.viewer,
    name: "A teammate",
    image: undefined,
    rung: "drive",
    requested_rung: null,
    requested_at: null,
    updated_at: 1,
  };
  const asking: ParticipantRow = {
    ...participant,
    participant_id: "asking" as Id<"session_participants">,
    name: "Robin",
    rung: "view",
    requested_rung: "drive",
    requested_at: 2,
  };
  const reply = Promise.withResolvers<{ status: string }>();
  const ui = await mountComposer(
    <CollabRequestBanner conversationId={row._id} />,
    {
      setup(backend) {
        backend.set(api.participants.requests, [participant, asking]);
        backend.set(api.guestSuggestions.listPending, []);
        backend.mutation(api.dispatch.dispatch, () => reply.promise);
      },
    },
  );
  for (const word of ["Robin", "Allow", "Deny", "Grant", "Refuse"])
    expect(ui.container.textContent).not.toContain(word);
  await act(() => button(ui.container, "Revoke").click());
  const stored = () =>
    useInboxStore.getState().participantRequests[participant.participant_id];
  expect(stored()?.rung).toBe("view");
  expect(ui.container.textContent).not.toContain("A teammate");
  await act(() =>
    ui.backend.set(api.participants.requests, [
      { ...participant, rung: "view" },
      asking,
    ]),
  );
  await act(() => reply.resolve({ status: "lowered" }));
  expect(stored()?.rung).toBe("view");
});

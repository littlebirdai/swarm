import { expect, test } from "bun:test";
import { act } from "react";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { RelayPresenceProvider } from "../relay-presence-provider";
import { useInboxStore } from "../../store/inboxStore";
import { mountWeb } from "../../test-helpers/mountWeb";
import { NO_PARTICIPANT_ACCESS } from "../../test-helpers/participant-access";
import { pending } from "../../test-helpers/testConvex";
import {
  ok,
  relayMountFixture,
} from "../../test-helpers/relay-presence-testkit";
import {
  ana,
  me,
  fakeBaton,
  collaborator,
  createComposerMount,
  button,
} from "../../test-helpers/composer-control-fixture";

const mountComposer = createComposerMount(mountWeb);
const { sockets, WebSocket: TestSocket } = relayMountFixture();

test("Suggest has its own icon and busy appearance and never offers Send together", async () => {
  const conv = "k".repeat(32);
  const hub = { kind: "session" as const, id: `viewer:${conv}` };
  const fake = fakeBaton();
  const show = (role: "sender" | "suggester") => (
    <RelayPresenceProvider>
      {collaborator(conv, fake.control(conv, { role, driver: ana }))}
    </RelayPresenceProvider>
  );
  const ui = await mountComposer(show("sender"), {
    setup(backend) {
      window.WebSocket = TestSocket;
      useInboxStore.setState({
        currentUser: { _id: me.id, name: me.name } as never,
      });
      backend.set(api.relayGrants.viewerTarget, {
        viewer: me.id as Id<"users">,
        hub: hub.id,
        tier: "member",
      });
      backend.set(api.relayGrants.viewerIdentities, [
        {
          user_id: ana.id as Id<"users">,
          user_name: ana.name,
          user_color: "#123456",
          user_image: undefined,
        },
      ]);
      backend.set(api.relayGrants.viewerSendRights, [
        { user_id: ana.id as Id<"users">, can_send: true },
      ]);
      backend.mutation(api.relayGrants.mint, ok);
      backend.set(api.devices.getConversationMachine, pending);
      backend.set(api.participants.mine, NO_PARTICIPANT_ACCESS);
      backend.set(api.teamSuggestions.listMine, pending);
      backend.set(api.docSync.getSnapshot, pending);
    },
  });
  const [socket] = sockets;
  await act(() =>
    socket.join(["presence", "draft_preview", "draft_claim"], hub),
  );
  const frame = (type: string, seq: number, payload: object) => ({
    v: 1,
    hub,
    type,
    user_id: ana.id,
    connection_id: "ana-tab",
    seq,
    ttl_ms: 15_000,
    ...payload,
  });
  await act(async () => {
    socket.message(frame("presence", 1, { state: "active", in_draft: false }));
    socket.message(
      frame("draft_preview", 2, { preview: { text: "Draft from Ana" } }),
    );
    await Promise.resolve();
  });
  const together = () => ui.container.querySelector("[data-sv-send-together]");
  expect(together()).not.toBeNull();
  await ui.rerender(show("suggester"));
  expect(together()).toBeNull();
  await ui.type("Suggestion");
  const suggest = button(ui.container, "Suggest");
  expect(suggest.querySelector("svg")?.getAttribute("class")).toContain(
    "lucide-lightbulb",
  );
  await act(() => suggest.click());
  await ui.type("Next draft");
  expect(suggest.disabled).toBe(true);
  expect(suggest.querySelector("svg")?.getAttribute("class")).toContain(
    "animate-spin",
  );
  expect(suggest.className).toContain("cursor-not-allowed");
  await fake.reply("accepted");
});

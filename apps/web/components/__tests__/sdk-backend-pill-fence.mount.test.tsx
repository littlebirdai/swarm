import { expect, test } from "bun:test";
import { api } from "@codecast/convex/convex/_generated/api";
import { expectAbsent, expectPresent } from "../../test-helpers/domExpect";
import { mountWeb } from "../../test-helpers/mountWeb";
import { pending } from "../../test-helpers/testConvex";
import { webBuilders } from "../../test-helpers/builders";
import { TmuxAttachPill } from "../TmuxAttachPill";

const builders = webBuilders("sdk-backend-pill-fence.mount.test.tsx");
const session = builders.session.build({ message_count: 4 });

async function mountPill(fenced: boolean) {
  return mountWeb(
    <TmuxAttachPill
      agentType="claude"
      isLive
      canSwitchBackend
      conversationKey={session._id}
    />,
    {
      setup(backend, store) {
        backend.set(api.devices.getConversationMachine, pending);
        store.syncTable("sessions", [{ ...session, claude_backend: "sdk" }]);
        store.syncTable("conversations", [
          {
            _id: session._id,
            execution_protocol_state: fenced ? "fenced" : undefined,
          },
        ]);
      },
    },
  );
}

test("an Agent SDK pill offers the move to a terminal off the fenced runtime", async () => {
  await mountPill(false);
  expectPresent(document.querySelector("button[data-sdk-pill]"));
});

test("a fenced Claude session shows the Agent SDK pill with no move to a terminal", async () => {
  await mountPill(true);
  expectPresent(document.querySelector("span[data-sdk-pill]"));
  expectAbsent(document.querySelector("button[data-sdk-pill]"));
  expect(document.querySelector("[data-sdk-pill]")?.textContent).not.toContain(
    "terminal",
  );
});

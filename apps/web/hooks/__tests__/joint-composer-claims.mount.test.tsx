import { expect, test } from "bun:test";
import { act } from "react";
import { useJointComposer } from "../useJointComposer";
import type { PresenceRow } from "../useDocPresence";
import { useInboxStore } from "../../store/inboxStore";
import { mountWeb } from "../../test-helpers/mountWeb";

const me = "m".repeat(32);

function row(canSend: boolean | undefined): PresenceRow {
  return {
    user_id: "a".repeat(32),
    user_name: "Ann",
    user_color: "#123456",
    can_send: canSend,
    claims: [{ user_id: me, text: "ship it", at: 1, how: "joint", seq: 4 }],
  };
}

function Composer({
  present,
  applied,
}: {
  present: PresenceRow[];
  applied: string[];
}) {
  useJointComposer({
    conversationId: "c".repeat(32),
    present,
    me: "Me",
    draft: "ship it and more",
    applyDraft: (rest) => applied.push(rest),
  });
  return null;
}

test("a claim from someone who may not send never edits my draft", async () => {
  const applied: string[] = [];
  const ui = await mountWeb(
    <Composer present={[row(false)]} applied={applied} />,
    {
      setup() {
        useInboxStore.setState({ currentUser: { _id: me } as never });
      },
    },
  );
  await ui.rerender(<Composer present={[row(undefined)]} applied={applied} />);
  expect(applied).toEqual([]);
  await act(() =>
    ui.rerender(<Composer present={[row(true)]} applied={applied} />),
  );
  expect(applied).toEqual(["and more"]);
  await ui.close();
});

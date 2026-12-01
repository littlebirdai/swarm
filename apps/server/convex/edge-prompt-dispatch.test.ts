import { expect, test } from "bun:test";
import {
  edgePromptFixture,
  installEdgePromptTestClock,
} from "../test-helpers/edge-prompt.testkit";
import { api } from "./_generated/api";

installEdgePromptTestClock();

test("web dispatch answers by card ID and returns the first answer on a repeat", async () => {
  const f = await edgePromptFixture("permission");
  const answer = { type: "deny", message: "Use a different command." } as const;
  const [card] = await f.browser.query(api.permissions.getPendingPermissions, {
    conversation_id: f.conversation,
  });
  const action = {
    action: "answerApprovalCard",
    args: [f.cardId, answer, false, card!.prompt_digest],
  };
  expect(await f.browser.mutation(api.dispatch.dispatch, action)).toMatchObject(
    {
      status: "accepted",
    },
  );
  expect(await f.rows()).toMatchObject([
    { ...f.address, actor_user_id: f.owner, answer },
  ]);
  expect(await f.browser.mutation(api.dispatch.dispatch, action)).toMatchObject(
    {
      status: "refused",
      code: "ALREADY_ANSWERED",
    },
  );
  expect(await f.rows()).toHaveLength(1);
});

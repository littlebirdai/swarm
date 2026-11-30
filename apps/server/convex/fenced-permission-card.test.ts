import { expect, test } from "bun:test";
import { api } from "./_generated/api";
import {
  edgePromptFixture,
  installEdgePromptTestClock,
} from "../test-helpers/edge-prompt.testkit";

installEdgePromptTestClock();

test.each(["permission", "question"] as const)(
  "the daemon recovers open %s cards from its own fenced conversation",
  async (kind) => {
    const f = await edgePromptFixture(kind);
    const stale = await f.createCard("other-prompt");
    await f.t.mutation(api.permissions.cancelPermissionRequest, {
      permission_id: stale,
      api_token: f.bearer,
    });
    const query = api.permissions.listOwnedPromptCards;
    const args = {
      conversation_id: f.conversation,
      paginationOpts: { cursor: null, numItems: 64 },
    };
    await expect(
      f.t.query(query, { ...args, api_token: f.wrongUser }),
    ).rejects.toThrow("Fenced prompt cards are unavailable");
    expect(
      await f.t.query(query, { ...args, api_token: f.bearer }),
    ).toMatchObject({
      page: [
        {
          kind,
          id: f.target.prompt_id,
          turn: f.target.turn_id,
          rowId: f.cardId,
        },
      ],
    });
  },
);

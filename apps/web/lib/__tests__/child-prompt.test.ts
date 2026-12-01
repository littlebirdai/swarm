import { describe, expect, test } from "bun:test";
import { shouldShowInInbox } from "@codecast/inbox/inboxProjection";
import {
  childPromptLabel,
  resolveChildPromptForParent,
  rootRollupParentId,
} from "../child-prompt";

function makeSession(
  id: string,
  extra: Record<string, unknown> = {},
): Record<string, any> {
  return {
    _id: id,
    user_id: "u1",
    status: "active",
    updated_at: 10_000,
    message_count: 2,
    title: `Session ${id}`,
    ...extra,
  };
}

describe("child prompt rollup and inbox exclusion", () => {
  test("child and grandchild stay out of the inbox and roll up to the root parent", () => {
    const parent = makeSession("parent");
    const child = makeSession("child", {
      parent_conversation_id: "parent",
      is_subagent: true,
    });
    const grandchild = makeSession("grandchild", {
      parent_conversation_id: "child",
      is_subagent: true,
    });
    const byId = { parent, child, grandchild };

    expect(shouldShowInInbox(parent as any)).toBe(true);
    expect(shouldShowInInbox(child as any)).toBe(false);
    expect(shouldShowInInbox(grandchild as any)).toBe(false);

    expect(rootRollupParentId(parent as any, byId as any)).toBeNull();
    expect(rootRollupParentId(child as any, byId as any)).toBe("parent");
    expect(rootRollupParentId(grandchild as any, byId as any)).toBe("parent");
  });

  test("resolves a grandchild permission prompt on the root parent row", () => {
    const now = 20_000;
    const parent = makeSession("parent", { updated_at: now });
    const child = makeSession("child", {
      parent_conversation_id: "parent",
      is_subagent: true,
      updated_at: now,
    });
    const grandchild = makeSession("grandchild", {
      parent_conversation_id: "child",
      is_subagent: true,
      title: "Run db migration",
      agent_status: "permission_blocked",
      updated_at: now,
    });

    const prompt = resolveChildPromptForParent(
      parent as any,
      { parent, child, grandchild } as any,
      {},
      {},
      now,
    );
    expect(prompt).toEqual({
      conversation_id: "grandchild",
      title: "Run db migration",
      kind: "permission",
    });
    expect(childPromptLabel(prompt!)).toBe("Run db migration needs permission");
  });

  test("falls back to overlay child_prompt when child is outside the local window", () => {
    const now = 20_000;
    const parent = makeSession("parent", {
      child_asking: true,
      child_asking_until: now + 60_000,
      child_prompt: {
        conversation_id: "remote-child",
        title: "Deploy worker",
        kind: "question",
      },
    });

    const prompt = resolveChildPromptForParent(
      parent as any,
      { parent } as any,
      {},
      {},
      now,
    );
    expect(prompt).toEqual({
      conversation_id: "remote-child",
      title: "Deploy worker",
      kind: "question",
    });
    expect(childPromptLabel(prompt!)).toBe("Deploy worker has a question");

    const expired = resolveChildPromptForParent(
      parent as any,
      { parent } as any,
      {},
      {},
      now + 120_000,
    );
    expect(expired).toBeNull();
  });

  test("formats decision child prompt labels", () => {
    expect(
      childPromptLabel({
        conversation_id: "c1",
        title: null,
        kind: "decision",
      }),
    ).toBe("Child agent needs a decision");
  });
});

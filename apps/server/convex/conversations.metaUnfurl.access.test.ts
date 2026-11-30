import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import {
  resolveConversation,
  getConversationMention,
} from "./conversationLookup";

const OWNER = "u_owner";
const STRANGER = "u_stranger";

function tables(convExtra: Record<string, any> = {}): Record<string, any[]> {
  return {
    users: [
      { _id: OWNER, name: "Owner" },
      { _id: STRANGER, name: "Stranger" },
    ],
    conversations: [
      {
        _id: "conv",
        user_id: OWNER,
        is_private: true,
        title: "Secret refactor",
        idle_summary: "leaking secrets",
        model: "claude",
        status: "active",
        project_path: "/Users/owner/secret",
        message_count: 5,
        share_token_at: Date.now(),
        ...convExtra,
      },
    ],
    messages: [
      {
        _id: "m1",
        conversation_id: "conv",
        role: "user",
        content: "my secret prompt",
      },
    ],
  };
}

function ctx(userId: string | null, t: Record<string, any[]>) {
  return {
    auth: {
      async getUserIdentity() {
        return userId ? { subject: `${userId}|session` } : null;
      },
    },
    db: makeFakeDb(t),
  } as any;
}

const resolve = (
  uid: string | null,
  t: Record<string, any[]>,
  shareToken?: string,
) =>
  (resolveConversation as any)._handler(ctx(uid, t), {
    id: "conv",
    ...(shareToken ? { share_token: shareToken } : {}),
  });
const mention = (uid: string | null, t: Record<string, any[]>) =>
  (getConversationMention as any)._handler(ctx(uid, t), {
    conversation_id: "conv",
  });

describe("resolveConversation access gate", () => {
  test("a signed-out caller gets denied for a private session", async () => {
    expect(await resolve(null, tables())).toEqual({
      access_level: "denied",
      conversation_id: null,
    });
  });

  test("a signed-out caller presenting the share token gets denied: the link needs a sign-in", async () => {
    expect(await resolve(null, tables({ share_token: "tok" }), "tok")).toEqual({
      access_level: "denied",
      conversation_id: null,
    });
  });

  test("a signed-out caller with a bare id gets denied even when a share token exists", async () => {
    expect(await resolve(null, tables({ share_token: "tok" }))).toEqual({
      access_level: "denied",
      conversation_id: null,
    });
  });

  test("a signed-out caller presenting a wrong token gets denied", async () => {
    expect(
      await resolve(null, tables({ share_token: "tok" }), "guess"),
    ).toEqual({
      access_level: "denied",
      conversation_id: null,
    });
  });

  test("a signed-in stranger with a bare id gets denied even when a share token exists", async () => {
    expect(await resolve(STRANGER, tables({ share_token: "tok" }))).toEqual({
      access_level: "denied",
      conversation_id: null,
    });
  });

  test("a signed-in stranger presenting a wrong token gets denied", async () => {
    expect(
      await resolve(STRANGER, tables({ share_token: "tok" }), "guess"),
    ).toEqual({
      access_level: "denied",
      conversation_id: null,
    });
  });

  test("the owner resolves their own conversation", async () => {
    expect(await resolve(OWNER, tables())).toEqual({
      access_level: "owner",
      conversation_id: "conv",
    });
  });

  test("a signed-in viewer presenting the share token resolves as shared", async () => {
    expect(
      await resolve(STRANGER, tables({ share_token: "tok" }), "tok"),
    ).toEqual({
      access_level: "shared",
      conversation_id: "conv",
    });
  });
});

describe("getConversationMention gate", () => {
  test("a stranger gets nothing for a private session", async () => {
    expect(await mention(STRANGER, tables())).toBeNull();
  });

  test("the owner gets the mention pill data", async () => {
    const r = await mention(OWNER, tables());
    expect(r?.idle_summary).toBe("leaking secrets");
  });
});

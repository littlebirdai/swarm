import { describe, expect, test } from "bun:test";
import {
  isNestingRefusalError,
  reportNestingRefusal,
} from "./session-nesting-refusal.js";

describe("session nesting refusal reporting", () => {
  test("classifies depth, tree, and machine nesting refusals", () => {
    expect(
      isNestingRefusalError(
        "SESSION_NESTING_DEPTH_LIMIT: Cannot start a child session beyond 2 nesting levels",
      ),
    ).toBe("depth");
    expect(
      isNestingRefusalError(
        "SESSION_NESTING_TREE_LIMIT: session tree already has 8 live agents",
      ),
    ).toBe("tree");
    expect(
      isNestingRefusalError(
        "SESSION_NESTING_MACHINE_LIMIT: machine already has 4 live agents",
      ),
    ).toBe("machine");
    expect(isNestingRefusalError("Parent session not found")).toBeNull();
  });

  test("posts a depth-limit refusal to /cli/nesting/refusal for the parent", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchFn = async (url: string, init?: RequestInit) => {
      calls.push({
        url,
        body: JSON.parse(String(init?.body ?? "{}")),
      });
      return new Response(
        JSON.stringify({ reported: true, parent_conversation_id: "child-1" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const result = await reportNestingRefusal({
      siteUrl: "https://swarm.example",
      authToken: "tok-1",
      childSession: "grandchild-uuid",
      reason:
        "SESSION_NESTING_DEPTH_LIMIT: Cannot start a child session beyond 2 nesting levels",
      prompt: "start a fourth level",
      fetchFn,
    });

    expect(result).toEqual({
      reported: true,
      kind: "depth",
      parentConversationId: "child-1",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://swarm.example/cli/nesting/refusal");
    expect(calls[0]!.body).toEqual({
      api_token: "tok-1",
      child_session: "grandchild-uuid",
      reason:
        "SESSION_NESTING_DEPTH_LIMIT: Cannot start a child session beyond 2 nesting levels",
      requested_prompt: "start a fourth level",
    });
  });

  test("does not post for non-nesting errors or missing child session", async () => {
    let called = false;
    const fetchFn = async () => {
      called = true;
      return new Response("{}", { status: 200 });
    };

    const nonNesting = await reportNestingRefusal({
      siteUrl: "https://swarm.example",
      authToken: "tok-1",
      childSession: "grandchild-uuid",
      reason: "Authentication failed",
      fetchFn,
    });
    expect(nonNesting).toEqual({ reported: false, kind: null });
    expect(called).toBe(false);

    const noChild = await reportNestingRefusal({
      siteUrl: "https://swarm.example",
      authToken: "tok-1",
      childSession: undefined,
      reason: "SESSION_NESTING_DEPTH_LIMIT: too deep",
      fetchFn,
    });
    expect(noChild).toEqual({ reported: false, kind: "depth" });
    expect(called).toBe(false);
  });
});

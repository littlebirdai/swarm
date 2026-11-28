import { describe, expect, test } from "bun:test";
import {
  NOTIFICATION_KINDS,
  notificationHref,
  notificationRoute,
  notificationTypeLabel,
  showsAgentIcon,
  typeColors,
  typeLabels,
} from "./notificationTypes";

describe("notificationTypes", () => {
  test("exposes only the three notification kinds", () => {
    expect(NOTIFICATION_KINDS).toEqual(["done", "needs_you", "failed"]);
    expect(Object.keys(typeLabels)).toEqual(["done", "needs_you", "failed"]);
    expect(Object.keys(typeColors)).toEqual(["done", "needs_you", "failed"]);
    expect(notificationTypeLabel("done")).toBe("done");
    expect(notificationTypeLabel("needs_you")).toBe("needs you");
    expect(notificationTypeLabel("failed")).toBe("failed");
  });

  test("shows agent icon only for session rows without a human actor", () => {
    expect(
      showsAgentIcon({
        type: "done",
        conversation: { _id: "c1" },
      }),
    ).toBe(true);
    expect(
      showsAgentIcon({
        type: "needs_you",
        conversation: { _id: "c1" },
        actor_user_id: "u1",
      }),
    ).toBe(false);
    expect(
      showsAgentIcon({
        type: "failed",
      }),
    ).toBe(false);
  });

  test("routes kept entity types directly and drops deleted entity types", () => {
    expect(notificationRoute("task", "ct-1")).toBe("/tasks/ct-1");
    expect(notificationRoute("doc", "doc-1")).toBe("/docs/doc-1");
    expect(notificationRoute("plan", "pl-1")).toBe("/plans/pl-1");
    expect(notificationRoute("chat_channel", "ch-1", "m-2")).toBe(
      "/chat/ch-1?m=m-2",
    );
    expect(notificationRoute("team", "t-1")).toBe("/settings/team");
    expect(notificationRoute("metric_watch", "mw-1")).toBe("/ops/metrics/mw-1");
    expect(notificationRoute("deploy", "dp-1")).toBe("/deploys?deploy=dp-1");
    expect(notificationRoute("org_role", "r-1")).toBe("/org/r-1");
    expect(notificationRoute("code", "codecast-sh/swarm#42")).toBe(
      "/pr/codecast-sh/swarm/42",
    );
    expect(notificationRoute("device", "d-1")).toBe("/settings/devices");
    expect(notificationRoute("machine", "mac-1")).toBe(
      "/resources?offload=mac-1",
    );
    expect(notificationRoute("passkey", "u-1")).toBe("/settings/accounts");
    expect(notificationRoute("weekly_card", "2026-W47")).toBeNull();
    expect(
      notificationHref({
        link: "/decisions/sd-4",
        entity_type: "conversation",
        entity_id: "c1",
        conversation_id: "c1",
      }),
    ).toBe("/decisions/sd-4");
    expect(notificationHref({ conversation_id: "c1" })).toBe(
      "/conversation/c1",
    );
  });
});

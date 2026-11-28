import { v } from "convex/values";

export const NOTIFICATION_KINDS = ["done", "needs_you", "failed"] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export const ENTITY_TYPE = v.union(
  v.literal("task"),
  v.literal("doc"),
  v.literal("plan"),
  v.literal("conversation"),
  v.literal("artifact"),
  v.literal("chat_channel"),
  v.literal("device"),
  v.literal("code"),
  v.literal("org_role"),
  v.literal("team"),
  v.literal("machine"),
  v.literal("passkey"),
  v.literal("metric_watch"),
  v.literal("deploy"),
);

export const NOTIFICATION_TYPE = v.union(
  v.literal("done"),
  v.literal("needs_you"),
  v.literal("failed"),
);

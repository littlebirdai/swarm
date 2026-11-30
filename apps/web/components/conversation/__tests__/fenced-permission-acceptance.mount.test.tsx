import { expect, test } from "bun:test";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { PermissionStackView } from "../../permission-card";
import { ModernPermissionStack } from "../ModernPermissionStack";
import { mountWeb } from "../../../test-helpers/mountWeb";

const conversation = "a".repeat(32) as Id<"conversations">;
const permissionId = "c".repeat(32) as Id<"pending_permissions">;
const prompt = "1:app-server:string:approval";
const permission = {
  _id: permissionId,
  _creationTime: 1,
  session_id: "provider-session",
  arguments_preview: "",
  conversation_id: conversation,
  status: "pending" as const,
  tool_name: "Read",
  fenced_prompt_id: prompt,
  fenced_prompt_turn_id: "turn",
  created_at: 1,
};

test.each([
  ["classic", PermissionStackView],
  ["modern", ModernPermissionStack],
] as const)(
  "bulk permission actions are disabled when every %s row is in flight",
  async (_style, Stack) => {
    const pending = [permission, { ...permission, _id: "other" }];
    const web = await mountWeb(
      <Stack
        pending={pending}
        inflight={new Set(pending.map(({ _id }) => _id))}
        onApprove={() => {}}
        onDeny={() => {}}
        onApproveAll={() => {}}
        onDenyAll={() => {}}
      />,
    );
    try {
      for (const label of ["Approve all", "Deny all"]) {
        const button = [...web.container.querySelectorAll("button")].find(
          (candidate) => candidate.textContent?.trim() === label,
        );
        expect(button?.disabled).toBe(true);
      }
    } finally {
      await web.close();
    }
  },
);

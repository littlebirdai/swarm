import { expect, test } from "bun:test";
import { act } from "react";
import {
  pendingApprovalCard,
  pendingApprovalCardDigest,
} from "../../../test-helpers/pending-approval-card";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { PermissionStack, PermissionStackView } from "../../permission-card";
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

test("A10 approving all submits one answer per open card and skips a settled card", async () => {
  const keys = ["a", "b", "c"].map(
    (letter) => letter.repeat(32) as Id<"pending_permissions">,
  );
  const permissions = keys.map((id, i) => ({
    ...pendingApprovalCard(conversation, id),
    tool_name: "Read",
    kind: "permission" as const,
    status: i === 2 ? ("approved" as const) : ("pending" as const),
  }));
  const calls: unknown[] = [];
  const dispatchOwner = {};
  const web = await mountWeb(<PermissionStack permissions={permissions} />, {
    setup: (_backend, store) => {
      store.syncTable("pendingPermissions", permissions, {});
      store._setDispatch(
        async (action, args) => {
          calls.push({ action, args });
          return null;
        },
        { owner: dispatchOwner },
      );
    },
  });
  try {
    const approve = [...web.container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim().endsWith("Approve all"),
    );
    expect(approve).toBeDefined();
    await act(async () => approve!.click());
    expect(calls).toEqual(
      keys.slice(0, 2).map((id) => ({
        action: "answerApprovalCard",
        args: [id, { type: "allow" }, false, pendingApprovalCardDigest(id)],
      })),
    );
  } finally {
    web.store.getState()._clearDispatch(dispatchOwner);
    await web.close();
  }
});

import { expect, test } from "bun:test";
import { isUnattendedConversation } from "../src/unattended";

test.each([undefined, false, true] as const)(
  "only the explicit unattended flag controls approval attendance (%s)",
  (unattended) => {
    const row = {
      unattended,
      is_subagent: true,
      is_workflow_sub: true,
      anchor_id: "anchor",
      agent_task_id: "trigger",
    };
    expect(isUnattendedConversation(row)).toBe(unattended === true);
  },
);

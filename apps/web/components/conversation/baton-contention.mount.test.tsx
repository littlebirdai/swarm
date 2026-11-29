import { expect, test } from "bun:test";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import {
  claimState,
  publishClaim,
  show,
} from "../../test-helpers/live-composer-fixture";

test("the baton shows only while a second person waits on the holder", async () => {
  const row = claimState();
  const ui = await show(row);
  expect(ui.container.textContent).not.toContain("Driving");
  await publishClaim(ui, {
    ...row,
    queue: {
      items: [{ id: "mine" as Id<"pending_messages">, sender: row.viewer }],
      more: false,
      others_waiting: false,
    },
  });
  expect(ui.container.textContent).not.toContain("Driving");
  await publishClaim(ui, {
    ...row,
    queue: {
      items: [{ id: "mine" as Id<"pending_messages">, sender: row.viewer }],
      more: true,
      others_waiting: true,
    },
  });
  expect(ui.container.textContent).toContain("Driving · You");
  await publishClaim(ui, row);
  expect(ui.container.textContent).not.toContain("Driving");
});

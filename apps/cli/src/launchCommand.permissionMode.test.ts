import { expect, test } from "bun:test";
import { claudePermissionFlagsFor } from "./launchCommand.js";

test.each([
  undefined,
  "default",
  "acceptEdits",
  "plan",
  "bypassPermissions",
  "unknown",
])("L1 uses default mode when the previous mode was %s", (mode) => {
  expect(claudePermissionFlagsFor(mode, null)).toBe(
    "--permission-mode default",
  );
});

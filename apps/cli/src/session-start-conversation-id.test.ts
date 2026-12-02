import { expect, test } from "bun:test";
import { sessionStartConversationId } from "./daemon";

test("launch tracking ignores malformed and non-launch commands", () => {
  for (const command of ["start_session", "resume_session"]) {
    expect(
      sessionStartConversationId({
        command,
        args: '{"conversation_id":"conv"}',
      }),
    ).toBe("conv");
    for (const args of ["{", "null", '{"conversation_id":1}'])
      expect(sessionStartConversationId({ command, args })).toBeUndefined();
  }
  expect(
    sessionStartConversationId({
      command: "kill_session",
      args: '{"conversation_id":"conv"}',
    }),
  ).toBeUndefined();
});

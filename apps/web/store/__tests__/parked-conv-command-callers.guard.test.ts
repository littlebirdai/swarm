import { describe, expect, test } from "bun:test";

async function source(path: string): Promise<string> {
  return await Bun.file(new URL(path, import.meta.url)).text();
}

describe("parked convCommand caller policy", () => {
  test("restart surfaces keep a durably parked request in their recovery state", async () => {
    // The session page (QueuePageClient) holds the one resume ladder; the
    // board's drill-in mounts it too.
    const [restartHook, commands, queuePage] = await Promise.all([
      source("../../../../packages/client-hooks/src/use-session-restart.ts"),
      source("../../../../packages/client-models/src/session-commands.ts"),
      source("../../app/inbox/QueuePageClient.tsx"),
    ]);

    expect(restartHook).toContain("if (isParkedDispatchError(err)) return;");
    // A parked restart keeps its row in flight; any other refusal settles the
    // row failed, which is what the hook's phase reads.
    expect(commands).toMatch(
      /if \(!isParkedDispatchError\(error\)\)\s*recordSessionCommandDispatchError\(requestId, error\);/,
    );
    expect(restartHook).toContain("restartPhaseOf(gesture, now)");
    expect(
      queuePage.match(/isParkedDispatchError/g)?.length ?? 0,
    ).toBeGreaterThanOrEqual(3);
    expect(queuePage).toContain('setResumeState("failed")');
  });

  test("project switch and kill callers suppress only parked:true failures", async () => {
    const [conversationView, sessionsPage, globalPanel] = await Promise.all([
      source("../../components/conversation/session-controls.tsx"),
      source("../../app/sessions/page.tsx"),
      source("../../components/GlobalSessionPanel.tsx"),
    ]);

    expect(conversationView).toMatch(
      /if \(!isParkedDispatchError\(err\)\)\s*toastWriteError\(err, "Failed to switch project"\);/,
    );
    // The sessions page kills through the shared gesture (the store's kill
    // action and its undo), never a convCommand of its own.
    expect(sessionsPage).toContain("killWithNotice(s.conversation_id)");
    expect(sessionsPage).not.toContain('"killSession"');
    expect(globalPanel).toContain("if (isParkedDispatchError(err)) return;");
    // Any other failure is still reported: once, in words (toastWriteError
    // stays quiet only when the dispatch failure toast already said it).
    expect(globalPanel).toContain('toastWriteError(err, "Kill failed")');
  });

  test("fire-and-forget session controls observe their asyncAction rejection", async () => {
    // The conversation view owns rewind, a hook owns permission mode, and the
    // shared composer controls own Escape (the view and Threads cards both use it).
    const conversationView = [
      await source("../../components/conversation/use-fork-navigation.ts"),
      await source("../../hooks/usePermissionModeSwitch.ts"),
      await source("../../hooks/useSessionComposerControls.ts"),
    ].join("\n");

    for (const command of ["setPermissionMode", "rewindSession"]) {
      expect(conversationView).toMatch(
        new RegExp(
          `convCommand\\(\\s*[^,;]+,\\s*"${command}"[^;]*?\\)\\.catch\\(\\(err\\)`,
        ),
      );
    }
    // Escape rides the store's sendEscape (it stamps the press time), which is
    // the same convCommand, and the composer observes its rejection.
    expect(conversationView).toMatch(
      /sendEscape\(conversationId\)\.catch\(\(err\)/,
    );
    expect(
      await source(
        "../../../../packages/client-store/src/slices/message-send-slice.ts",
      ),
    ).toMatch(
      /sendEscape: \(convId: string\) =>\s*get\(\)\.convCommand\(convId, "sendEscapeToSession"/,
    );
    expect(conversationView).toContain(
      "Escape queued — it will send when the connection recovers",
    );
    expect(conversationView).toContain(
      "if (isParkedDispatchError(err)) return;",
    );
    expect(conversationView).toContain(
      'toast.error(err instanceof Error ? err.message : "Failed to send Escape")',
    );
  });
});

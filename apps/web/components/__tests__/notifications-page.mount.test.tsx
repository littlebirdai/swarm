import { describe, expect, test } from "bun:test";
import { api } from "@codecast/convex/convex/_generated/api";
import { act } from "react";
import { NotificationsView } from "../../app/notifications/page";
import NotificationsSettingsPage from "../../app/settings/notifications/page";
import { flushSyncPublishes } from "../../store/syncTransaction";
import { webBuilders } from "../../test-helpers/builders";
import { mountWeb } from "../../test-helpers/mountWeb";

const NOW = 1_760_000_000_000;

function sampleUser(
  notification_preferences: Record<string, any> = {
    done: true,
    needs_you: true,
    failed: true,
  },
) {
  const { teamMember } = webBuilders("notifications-page.mount.test.tsx");
  return {
    ...teamMember.build({
      name: "Ada",
      email: "ada@example.test",
    }),
    notifications_enabled: true,
    notification_preferences,
  };
}

function sampleRows(userId: any) {
  return [
    {
      _id: "n-done" as any,
      recipient_user_id: userId,
      type: "done",
      conversation_id: "c-1" as any,
      conversation: {
        _id: "c-1",
        title: "Implement auth tests",
        agent_type: "claude_code",
      },
      message: "Claude Code finished your turn cleanly",
      read: false,
      created_at: NOW - 10_000,
    },
    {
      _id: "n-needs" as any,
      recipient_user_id: userId,
      type: "needs_you",
      entity_type: "conversation",
      entity_id: "c-2",
      conversation_id: "c-2" as any,
      link: "/decisions/sd-4",
      message: "Approve deploying API Gateway before Friday?",
      read: false,
      created_at: NOW - 20_000,
    },
    {
      _id: "n-failed" as any,
      recipient_user_id: userId,
      type: "failed",
      entity_type: "metric_watch",
      entity_id: "mw-1",
      link: "/ops/metrics/mw-1",
      message: "mw-1 Errors crossed its line: 15, line > 10",
      read: true,
      created_at: NOW - 30_000,
    },
  ];
}

describe("NotificationsPage", () => {
  test("shows only the three kinds tabs, renders all three rows, and opens targets in one click", async () => {
    const user = sampleUser();
    const rows = sampleRows(user._id);
    const { container, navigationLog } = await mountWeb(<NotificationsView />, {
      path: "/notifications",
      authenticated: true,
      dispatch: true,
      setup: (backend, store) => {
        backend.set(api.notifications.list, rows as any);
        backend.mutation(api.dispatch.dispatch, null);
        store.syncTable("currentUser", user as any);
        store.syncTable("notifications", rows as any);
        flushSyncPublishes();
      },
    });
    const buttons = [...container.querySelectorAll("button")].map(
      (b) => b.textContent?.trim() ?? "",
    );
    expect(buttons).toContain("All");
    expect(buttons).toContain("Done");
    expect(buttons).toContain("Needs you");
    expect(buttons).toContain("Failed");
    expect(container.textContent).not.toContain("Idle session");
    expect(container.textContent).not.toContain("Permissions");

    expect(container.textContent).toContain("done");
    expect(container.textContent).toContain("needs you");
    expect(container.textContent).toContain("failed");

    const clickTab = async (label: string) => {
      const btn = [...container.querySelectorAll("button")].find(
        (b) => b.textContent?.trim() === label,
      );
      expect(btn).toBeTruthy();
      await act(async () => {
        btn!.click();
      });
    };

    await clickTab("Done");
    expect(container.textContent).toContain(
      "Claude Code finished your turn cleanly",
    );
    expect(container.textContent).not.toContain(
      "Approve deploying API Gateway",
    );
    expect(container.textContent).not.toContain("mw-1 Errors crossed");

    await clickTab("Needs you");
    expect(container.textContent).toContain("Approve deploying API Gateway");
    expect(container.textContent).not.toContain("Claude Code finished");

    await clickTab("Failed");
    expect(container.textContent).toContain("mw-1 Errors crossed its line");
    expect(container.textContent).not.toContain(
      "Approve deploying API Gateway",
    );

    await clickTab("All");

    const openRowContaining = async (needle: string) => {
      const target = [...container.querySelectorAll("button")].find((el) =>
        el.textContent?.includes(needle),
      );
      expect(target).toBeTruthy();
      await act(async () => {
        target!.click();
      });
    };

    await openRowContaining("Claude Code finished");
    await openRowContaining("Approve deploying API Gateway");
    await openRowContaining("mw-1 Errors crossed");

    const pushed = navigationLog.map((e) => e.path);
    expect(pushed).toContain("/conversation/c-1");
    expect(pushed).toContain("/decisions/sd-4");
    expect(pushed).toContain("/ops/metrics/mw-1");
  });
});

describe("NotificationsSettingsPage", () => {
  test("offers only Done, Needs you, and Failed toggles in Kinds", async () => {
    const user = sampleUser();
    const { container } = await mountWeb(<NotificationsSettingsPage />, {
      path: "/settings/notifications",
      authenticated: true,
      setup: (_backend, store) => {
        store.syncTable("currentUser", user as any);
        flushSyncPublishes();
      },
    });

    const text = container.textContent ?? "";
    expect(text).toContain("Done");
    expect(text).toContain("Needs you");
    expect(text).toContain("Failed");
    expect(text).not.toContain("Session Idle");
    expect(text).not.toContain("Permission Requests");
    expect(text).not.toContain("Task Status Changes");
    expect(text).not.toContain("Idle Digest");
  });

  test("toggling a kind sends only that key and merges into existing store preferences", async () => {
    const dispatched: any[] = [];
    const user = sampleUser({
      session_idle: true,
      task_activity: true,
      done: true,
      needs_you: true,
      failed: false,
    });
    const { container, store } = await mountWeb(<NotificationsSettingsPage />, {
      path: "/settings/notifications",
      authenticated: true,
      dispatch: true,
      setup: (backend, store) => {
        backend.mutation(api.dispatch.dispatch, (args: any) => {
          dispatched.push(args);
          return null;
        });
        store.syncTable("currentUser", user as any);
        flushSyncPublishes();
      },
    });
    const doneToggle = container.querySelector(
      '[aria-label="Done"]',
    ) as HTMLElement | null;
    const failedToggle = container.querySelector(
      '[aria-label="Failed"]',
    ) as HTMLElement | null;
    expect(doneToggle).toBeTruthy();
    expect(failedToggle).toBeTruthy();
    await act(async () => {
      doneToggle!.click();
    });
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0].args[0].notification_preferences).toEqual({
      done: false,
    });
    expect(store.getState().currentUser.notification_preferences).toMatchObject(
      {
        done: false,
        needs_you: true,
        failed: false,
      },
    );
    await act(async () => {
      failedToggle!.click();
    });
    expect(dispatched).toHaveLength(2);
    expect(dispatched[1].args[0].notification_preferences).toEqual({
      failed: true,
    });
    expect(store.getState().currentUser.notification_preferences).toMatchObject(
      {
        done: false,
        needs_you: true,
        failed: true,
      },
    );
  });
});

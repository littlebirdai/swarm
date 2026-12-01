import { expect, test } from "bun:test";
import { workerHealthFields } from "@codecast/machines/worker-health";
import type { FunctionReturnType } from "convex/server";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { act } from "react";
import { replaceGlobals } from "../../../test-helpers/globals";
import { mountWeb } from "../../../test-helpers/mountWeb";
import { pending } from "../../../test-helpers/testConvex";
import { ShareControl } from "../../ShareControl";
import { ConversationView } from "../../conversation-view";
import { OwnedRecoveryWarning } from "../owned-recovery-warning";
import type { ConversationData } from "../types";

const conversationId = "h".repeat(32) as Id<"conversations">;
const parentId = "p".repeat(32) as Id<"conversations">;
const userId = "u".repeat(32) as Id<"users">;
const msg1Id = `${"m".repeat(31)}1` as Id<"messages">;
const msg2Id = `${"m".repeat(31)}2` as Id<"messages">;
const deviceId = "dev-head-1";

type DeviceRow = FunctionReturnType<typeof api.devices.listDevices>[number];

function makeDevice(overrides: Partial<DeviceRow> = {}): DeviceRow {
  return {
    ...workerHealthFields(),
    device_id: deviceId,
    label: "studio-mac",
    display_name: "Studio Mac",
    icon: undefined,
    icon_color: undefined,
    platform: "darwin",
    hostname: undefined,
    ssh_host: undefined,
    shared_team_ids: [],
    managed: undefined,
    last_seen: Date.now(),
    is_remote: false,
    line_host: false,
    local_project_roots: [],
    settings: undefined,
    cli_version: undefined,
    update_available: undefined,
    update_required: false,
    can_self_update: undefined,
    distribution: undefined,
    update_requested_at: undefined,
    update_state: undefined,
    update_error: undefined,
    model_inventory: undefined,
    provider_key_pubkey: undefined,
    managed_provider_ids: [],
    cloud_agent_blocks: undefined,
    git_plane: undefined,
    git_pubkey: undefined,
    host_readiness: undefined,
    cloud_host: undefined,
    wake_requested_at: undefined,
    cloud_wake: undefined,
    cloud_autoscale: undefined,
    daemon_started_at: undefined,
    loop_freeze_ms: undefined,
    loop_freeze_1h_ms: undefined,
    loop_freeze_max_ms: undefined,
    loop_freeze_top: undefined,
    pending_sync_count: undefined,
    oldest_pending_ms: undefined,
    pending_sync_messages: undefined,
    pending_sync_conversations: undefined,
    sync_no_progress_ms: undefined,
    tailnet: undefined,
    direct_links_off: undefined,
    reserved_for: undefined,
    peer_links: [],
    online: true,
    ...overrides,
  };
}

function makeConversation(
  overrides: Partial<ConversationData> = {},
): ConversationData {
  return {
    _id: conversationId,
    user_id: userId,
    owner_device_id: deviceId,
    short_id: "cx-head1",
    title: "Header extraction check",
    agent_type: "claude",
    model: "claude-sonnet-4-6",
    git_branch: "refactor/header",
    git_remote_url: "https://github.com/littlebirdai/swarm.git",
    parent_conversation_id: parentId,
    fork_children: [
      {
        _id: "f".repeat(32),
        title: "Forked branch",
        started_at: 10_000,
        username: "test",
      },
    ],
    messages: [
      {
        _id: msg1Id,
        timestamp: 10_000,
        role: "user",
        content: "First header prompt for tooltip",
      },
      {
        _id: msg2Id,
        timestamp: 11_000,
        role: "assistant",
        content: "Checking header matches",
      },
    ],
    ...overrides,
  };
}

function setInputValue(
  ui: Awaited<ReturnType<typeof mountWeb>>,
  input: HTMLInputElement,
  value: string,
) {
  const setter = Object.getOwnPropertyDescriptor(
    ui.dom.window.HTMLInputElement.prototype,
    "value",
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new ui.dom.window.Event("input", { bubbles: true }));
}

function setupBackend(
  backend: Parameters<
    NonNullable<Parameters<typeof mountWeb>[1]>["setup"] & Function
  >[0],
  store: Parameters<
    NonNullable<Parameters<typeof mountWeb>[1]>["setup"] & Function
  >[1],
) {
  store.syncTable("currentUser", { _id: userId });
  store.syncTable("clientState", {
    ui: { visual_style: "classic", simple_view: false },
  });
  store.syncTable("conversations", [makeConversation()]);
  for (const query of [
    api.transcripts.webCallsForConversation,
    api.devices.ownerDeviceDisplay,
    api.sessionOwnership.listOwners,
    api.conversationNav.getUserMessages,
    api.commentTwins.conversationComments,
    api.pendingMessages.getConversationPendingMessage,
    api.messages.getConversationImages,
    api.conversationPages.list,
    api.taskReads.webListByConversation,
    api.docSync.getPresence,
    api.sessionGoals.forConversation,
    api.guestSuggestions.listPending,
    api.quoteDrafts.listForConversation,
    api.externalEvents.listForConversation,
    api.workflows.webList,
    api.permissions.getPendingPermissions,
    api.commits.getCommitsForConversation,
    api.pull_requests.getPRsForConversation,
    api.pull_requests.sessionCardPRs,
    api.users.getMySkills,
    api.accountSwitch.listAccountProfiles,
    api.sessionAdopt.getAdoptState,
  ]) {
    backend.set(query, pending);
  }
  backend.set(api.devices.listDevices, [makeDevice()]);
  backend.set(api.messages.findAllMessagesByContent, {
    matches: [
      { message_id: msg1Id, timestamp: 10_000, match_count: 1 },
      { message_id: msg2Id, timestamp: 11_000, match_count: 1 },
    ],
    next_after_ts: null,
  });
  backend.mutation(api.users.requestTerminalEndpoints, {
    commands: [],
  });
  backend.mutation(api.dispatch.dispatch, null);
}

test("ConversationHeader renders title, branch link, device badge, ShareControl, parent link, branch map, and overflow menu", async () => {
  const ui = await mountWeb(
    <ConversationView
      conversation={makeConversation()}
      backHref="/"
      initialDensity="full"
      showMessageInput={false}
      autoFocusInput={false}
      headerExtra={
        <ShareControl
          label="session"
          path={`/conversation/${conversationId}`}
        />
      }
      headerEnd={<span data-test-end>End slot</span>}
    />,
    {
      authenticated: true,
      dispatch: true,
      setup: setupBackend,
    },
  );

  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  const header = ui.container.querySelector("header[data-sv-convhead]");
  expect(header).not.toBeNull();
  expect(header!.querySelector("[data-cc-conv-title]")?.textContent).toBe(
    "Header extraction check",
  );
  expect(header!.querySelector("[data-cc-facts]")).not.toBeNull();
  expect(header!.textContent).toContain("refactor/header");
  const runnerDevice = header!.querySelector("[data-runner-device]");
  expect(runnerDevice).not.toBeNull();
  expect(runnerDevice!.textContent).toContain("Studio Mac");
  expect(
    header!.querySelector('button[aria-label="Share session"]'),
  ).not.toBeNull();
  expect(header!.querySelector("[data-test-end]")?.textContent).toBe(
    "End slot",
  );

  const parentLink = header!.querySelector(
    `a[href="/conversation/${parentId}"]`,
  );
  expect(parentLink).not.toBeNull();

  const branchMapBtn = header!.querySelector<HTMLButtonElement>(
    "[data-branch-map-toggle]",
  );
  expect(branchMapBtn).not.toBeNull();
  expect(branchMapBtn!.textContent).toContain("2");

  expect(
    header!.querySelector('button[aria-label="Session menu"]'),
  ).not.toBeNull();
});

test("ConversationHeader handles IME-safe inline rename via Enter and blur and local search match stepping", async () => {
  const restoreCss = replaceGlobals({
    CSS: (globalThis as { CSS?: unknown }).CSS ?? {
      escape: (s: string) => s,
    },
  });
  try {
    const ui = await mountWeb(
      <ConversationView
        conversation={makeConversation()}
        backHref="/"
        initialDensity="full"
        showMessageInput={false}
        autoFocusInput={false}
      />,
      {
        authenticated: true,
        dispatch: true,
        setup: setupBackend,
      },
    );

    const openRename = async () => {
      const titleEl = ui.container.querySelector("[data-cc-conv-title]");
      expect(titleEl).not.toBeNull();
      await act(async () => {
        titleEl!.dispatchEvent(
          new window.MouseEvent("dblclick", { bubbles: true }),
        );
      });
      const input = ui.container.querySelector<HTMLInputElement>(
        'header[data-sv-convhead] input[class*="border-b"]',
      );
      expect(input).not.toBeNull();
      input!.focus();
      return input!;
    };

    let renameInput = await openRename();
    expect(renameInput.value).toBe("Header extraction check");

    await act(async () => {
      setInputValue(ui, renameInput, "Composed draft");
    });
    await act(async () => {
      renameInput.dispatchEvent(
        new window.KeyboardEvent("keydown", {
          key: "Escape",
          isComposing: true,
          bubbles: true,
        }),
      );
      renameInput.dispatchEvent(
        new window.KeyboardEvent("keydown", {
          key: "Enter",
          keyCode: 229,
          bubbles: true,
        }),
      );
    });
    expect(
      ui.container.querySelector(
        'header[data-sv-convhead] input[class*="border-b"]',
      ),
    ).not.toBeNull();
    expect(ui.store.getState().conversations[conversationId]?.title).toBe(
      "Header extraction check",
    );

    await act(async () => {
      setInputValue(ui, renameInput, "Renamed via Enter");
    });
    await act(async () => {
      renameInput.dispatchEvent(
        new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    });
    expect(
      ui.container.querySelector(
        'header[data-sv-convhead] input[class*="border-b"]',
      ),
    ).toBeNull();
    expect(ui.store.getState().conversations[conversationId]?.title).toBe(
      "Renamed via Enter",
    );

    await ui.rerender(
      <ConversationView
        conversation={makeConversation({ title: "Renamed via Enter" })}
        backHref="/"
        initialDensity="full"
        showMessageInput={false}
        autoFocusInput={false}
      />,
    );

    renameInput = await openRename();
    await act(async () => {
      setInputValue(ui, renameInput, "Renamed via blur");
    });
    await act(async () => {
      renameInput.blur();
    });
    expect(
      ui.container.querySelector(
        'header[data-sv-convhead] input[class*="border-b"]',
      ),
    ).toBeNull();
    expect(ui.store.getState().conversations[conversationId]?.title).toBe(
      "Renamed via blur",
    );

    const renameDispatches = ui.backend.mutations.filter(
      (m) =>
        m.name === "dispatch:dispatch" &&
        (m.args as { action?: string })?.action === "renameSession",
    );
    expect(renameDispatches).toHaveLength(2);

    const menuTrigger = ui.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Session menu"]',
    );
    await act(async () => {
      menuTrigger!.dispatchEvent(
        new window.KeyboardEvent("keydown", {
          key: "ArrowDown",
          bubbles: true,
        }),
      );
    });
    const searchItem = [
      ...document.body.querySelectorAll('[role="menuitem"]'),
    ].find((el) => el.textContent?.includes("Search in conversation"));
    expect(searchItem).toBeDefined();

    await act(async () => {
      (searchItem as HTMLElement).click();
    });

    const searchInput = ui.container.querySelector<HTMLInputElement>(
      "input[data-cc-conv-search-input]",
    );
    expect(searchInput).not.toBeNull();

    await act(async () => {
      setInputValue(ui, searchInput!, "header");
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });

    const header = ui.container.querySelector("header[data-sv-convhead]")!;
    expect(header.textContent).toContain("1/2");

    await act(async () => {
      searchInput!.dispatchEvent(
        new window.KeyboardEvent("keydown", {
          key: "Escape",
          isComposing: true,
          bubbles: true,
        }),
      );
      searchInput!.dispatchEvent(
        new window.KeyboardEvent("keydown", {
          key: "Enter",
          keyCode: 229,
          bubbles: true,
        }),
      );
    });
    expect(
      ui.container.querySelector("input[data-cc-conv-search-input]"),
    ).not.toBeNull();
    expect(header.textContent).toContain("1/2");

    await act(async () => {
      searchInput!.dispatchEvent(
        new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    });
    expect(header.textContent).toContain("2/2");

    await act(async () => {
      searchInput!.dispatchEvent(
        new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    expect(
      ui.container.querySelector("input[data-cc-conv-search-input]"),
    ).toBeNull();
  } finally {
    restoreCss();
  }
});

test("the owned recovery warning opens the earlier machine and clears when proof arrives", async () => {
  const lifecycle = {
    status: "active" as const,
    inbox_killed_at: null,
    inbox_stashed_at: null,
    inbox_dismissed_at: null,
    inbox_closed_at: null,
    inbox_pinned_at: null,
    has_pending_messages: false,
    agent_type: "claude_code" as const,
    closed: false,
    orphan_warning_epoch: 3,
    orphan_warning_device_id: "previous-device",
  };
  const query = api.conversationStatus.getConversationLifecycle;
  const ui = await mountWeb(
    <OwnedRecoveryWarning conversationId={conversationId} />,
    {
      authenticated: true,
      setup(backend, store) {
        store.syncTable("conversations", [
          {
            ...makeConversation(),
            execution_protocol_state: "fenced",
          },
        ]);
        backend.set(query, lifecycle);
      },
    },
  );
  const href = 'a[href="/resources?machine=previous-device"]';
  expect(ui.container.querySelector(href)?.textContent).toContain(
    "An earlier agent process may still be running",
  );
  await act(async () => {
    ui.backend.set(query, {
      ...lifecycle,
      orphan_warning_epoch: undefined,
      orphan_warning_device_id: undefined,
    });
  });
  expect(ui.container.querySelector(href)).toBeNull();
});

import { expect, test } from "bun:test";
import { act } from "react";
import { api } from "@codecast/convex/convex/_generated/api";
import { mountWeb } from "../../../test-helpers/mountWeb";
import { waitForDom } from "../../../test-helpers/waitForDom";
import { useInboxStore } from "../../../store/inboxStore";
import { ModGrantsPanel } from "../ModGrantsPanel";

const WORKSPACE = "user:u1";

type Grant = {
  extension_id: string;
  version_range: string;
  workspace: string;
  state: "uninstalled" | "requested" | "granted" | "suspended" | "revoked";
  capabilities: string[];
  requested_capabilities: string[];
  collections: unknown[];
  granted_by: undefined;
  machine_id: undefined;
  updated_at: number;
  revoked_at: undefined;
};

const grant = (
  extension_id: string,
  state: Grant["state"],
  capabilities: string[],
  requested: string[],
): Grant => ({
  extension_id,
  version_range: ">=0",
  workspace: WORKSPACE,
  state,
  capabilities,
  requested_capabilities: requested,
  collections: [],
  granted_by: undefined,
  machine_id: undefined,
  updated_at: 1,
  revoked_at: undefined,
});

const LINEAR_CAPS = ["net:https://api.linear.app", "secret:LINEAR_KEY"];

const OTHER_MODS = {
  m2: {
    _id: "m2",
    name: "team-board",
    title: "Team Board",
    user_id: "u2",
    team_id: "t1",
    shared: true,
    is_mine: false,
    enabled: true,
    has_server: true,
    code: "",
    rev: 1,
    version: 0,
    updated_at: 1,
    manifest: { name: "team-board", server: "server.ts" },
  },
  m3: {
    _id: "m3",
    name: "plain-pane",
    title: "Plain Pane",
    user_id: "u1",
    is_mine: true,
    enabled: true,
    code: "",
    rev: 1,
    version: 0,
    updated_at: 1,
    manifest: {
      name: "plain-pane",
      permissions: { fetch: ["https://api.linear.app"] },
    },
  },
};

async function mount(initial: Grant[], activeTeam: string | null = null) {
  let grants = initial;
  const move = (
    extensionId: string,
    state: Grant["state"],
    capabilities?: string[],
  ) => {
    if (!grants.some((row) => row.extension_id === extensionId))
      grants = [...grants, grant(extensionId, "uninstalled", [], [])];
    grants = grants.map((row) =>
      row.extension_id === extensionId
        ? {
            ...row,
            state,
            capabilities:
              state === "requested"
                ? row.capabilities
                : (capabilities ??
                  (state === "revoked" ? [] : row.capabilities)),
            requested_capabilities:
              state === "requested"
                ? (capabilities ?? [])
                : row.requested_capabilities,
          }
        : row,
    );
    return { id: "g1", state, capabilities: capabilities ?? [] };
  };
  const mounted = await mountWeb(<ModGrantsPanel />, {
    setup: (backend) => {
      useInboxStore.setState({
        currentUser: { _id: "u1", name: "Me" },
        clientState: { ui: { active_team_id: activeTeam } },
        mods: {
          ...OTHER_MODS,
          m1: {
            _id: "m1",
            name: "linear-sync",
            title: "Linear Sync",
            user_id: "u1",
            has_server: true,
            is_mine: true,
            enabled: true,
            code: "",
            rev: 1,
            version: 0,
            updated_at: 1,
            manifest: {
              name: "linear-sync",
              server: "server.ts",
              permissions: { fetch: ["https://api.linear.app"] },
              secrets: [
                { name: "LINEAR_KEY", origins: ["https://api.linear.app"] },
              ],
            },
          },
        },
      } as any);
      backend.set(api.extGrants.listWorkspaceGrants, () => grants);
      const answer =
        (state: Grant["state"]) =>
        (args: { extension_id: string; capabilities?: string[] }) => {
          const result = move(args.extension_id, state, args.capabilities);
          backend.set(api.extGrants.listWorkspaceGrants, () => grants);
          return result as any;
        };
      backend.mutation(api.extGrants.requestInstall, answer("requested"));
      backend.mutation(api.extGrants.approveGrant, answer("granted"));
      backend.mutation(api.extGrants.suspendGrant, answer("suspended"));
      backend.mutation(api.extGrants.resumeGrant, answer("granted"));
      backend.mutation(api.extGrants.revokeGrant, answer("revoked"));
      backend.mutation(api.extGrants.uninstallGrant, answer("uninstalled"));
    },
  });
  await act(() =>
    waitForDom(
      mounted.container,
      () => !!mounted.container.querySelector("[data-grant-row]"),
    ),
  );
  return mounted;
}

const phaseOf = (container: HTMLElement, extensionId: string) =>
  container
    .querySelector(`[data-grant-row="${extensionId}"] [data-grant-phase]`)
    ?.getAttribute("data-grant-phase");

const actionsOf = (container: HTMLElement, extensionId: string) =>
  [
    ...container.querySelectorAll(
      `[data-grant-row="${extensionId}"] [data-grant-action]`,
    ),
  ].map((button) => button.getAttribute("data-grant-action"));

const press = (container: HTMLElement, extensionId: string, action: string) =>
  act(async () => {
    (
      container.querySelector(
        `[data-grant-row="${extensionId}"] [data-grant-action="${action}"]`,
      ) as HTMLButtonElement
    ).click();
  });

const waitPhase = (
  container: HTMLElement,
  extensionId: string,
  phase: string,
) =>
  act(() =>
    waitForDom(container, () => phaseOf(container, extensionId) === phase),
  );

async function confirmReview(label: string) {
  const confirm = document.querySelector(
    '[role="dialog"] [data-switch-confirm]',
  ) as HTMLButtonElement;
  expect(confirm.textContent).toContain(label);
  await act(async () => confirm.click());
}

test("each grant shows its state, requested and approved capabilities, and only the moves its state allows", async () => {
  const { container, backend } = await mount([
    grant("pager", "granted", ["net:https://api.pager.test"], []),
    grant("archive", "revoked", [], ["read:issues"]),
  ]);
  expect(backend.queryRequests).toEqual([
    {
      name: "extGrants:listWorkspaceGrants",
      args: { workspace: WORKSPACE },
    },
  ]);
  expect(phaseOf(container, "linear-sync")).toBe("uninstalled");
  expect(phaseOf(container, "pager")).toBe("granted");
  expect(phaseOf(container, "archive")).toBe("revoked");
  expect(actionsOf(container, "linear-sync")).toEqual(["request"]);
  expect(actionsOf(container, "pager")).toEqual(["suspend", "revoke"]);
  expect(actionsOf(container, "archive")).toEqual(["request", "uninstall"]);
  expect(
    container.querySelector(
      '[data-grant-row="linear-sync"] [data-grant-caps="Requested"]',
    )?.textContent,
  ).toBe(`Requested${LINEAR_CAPS.join("")}`);
  expect(
    container.querySelector(
      '[data-grant-row="pager"] [data-grant-caps="Approved"]',
    )?.textContent,
  ).toBe("Approvednet:https://api.pager.test");
});

test("request, approve after review, suspend, resume after review and revoke move the grant", async () => {
  const { container, backend } = await mount([]);
  await press(container, "linear-sync", "request");
  await waitPhase(container, "linear-sync", "requested");
  expect(backend.mutations.at(-1)).toEqual({
    name: "extGrants:requestInstall",
    args: {
      workspace: WORKSPACE,
      extension_id: "linear-sync",
      version_range: ">=0",
      capabilities: LINEAR_CAPS,
    },
  });

  await press(container, "linear-sync", "approve");
  expect(backend.mutations).toHaveLength(1);
  await confirmReview("Approve Linear Sync");
  await waitPhase(container, "linear-sync", "granted");
  expect(backend.mutations.at(-1)).toEqual({
    name: "extGrants:approveGrant",
    args: {
      workspace: WORKSPACE,
      extension_id: "linear-sync",
      capabilities: LINEAR_CAPS,
    },
  });

  await press(container, "linear-sync", "suspend");
  await waitPhase(container, "linear-sync", "suspended");
  expect(actionsOf(container, "linear-sync")).toEqual(["resume", "revoke"]);

  await press(container, "linear-sync", "resume");
  await confirmReview("Resume Linear Sync");
  await waitPhase(container, "linear-sync", "granted");

  await press(container, "linear-sync", "revoke");
  await waitPhase(container, "linear-sync", "revoked");
  expect(backend.mutations.map((call) => call.name)).toEqual([
    "extGrants:requestInstall",
    "extGrants:approveGrant",
    "extGrants:suspendGrant",
    "extGrants:resumeGrant",
    "extGrants:revokeGrant",
  ]);
  expect(
    container.querySelector(
      '[data-grant-row="linear-sync"] [data-grant-caps="Approved"]',
    )?.textContent,
  ).toBe("ApprovedNone");
});

const rowNames = (container: HTMLElement) =>
  [...container.querySelectorAll("[data-grant-row]")].map((row) =>
    row.getAttribute("data-grant-row"),
  );

test("each workspace lists only the mods whose grants it holds, and skips mods with no server or local half", async () => {
  const { container } = await mount([]);
  expect(rowNames(container)).toEqual(["linear-sync"]);
});

test("a team workspace lists its shared mods and not a member's personal ones", async () => {
  const { container, backend } = await mount([], "t1");
  expect(backend.queryRequests).toEqual([
    { name: "extGrants:listWorkspaceGrants", args: { workspace: "team:t1" } },
  ]);
  expect(rowNames(container)).toEqual(["team-board"]);
});

for (const state of ["revoked", "uninstalled"] as const)
  test(`re-requesting a ${state} grant asks for the manifest's current capabilities`, async () => {
    const { container, backend } = await mount([
      grant("linear-sync", state, [], ["net:https://old.example"]),
    ]);
    expect(
      container.querySelector(
        '[data-grant-row="linear-sync"] [data-grant-caps="Requested"]',
      )?.textContent,
    ).toBe(`Requested${LINEAR_CAPS.join("")}`);
    await press(container, "linear-sync", "request");
    await waitPhase(container, "linear-sync", "requested");
    expect(backend.mutations).toEqual([
      {
        name: "extGrants:requestInstall",
        args: {
          workspace: WORKSPACE,
          extension_id: "linear-sync",
          version_range: ">=0",
          capabilities: LINEAR_CAPS,
        },
      },
    ]);
  });

import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { api } from "@codecast/convex/convex/_generated/api";
import type { FunctionArgs } from "convex/server";
import { mountWeb } from "../../test-helpers/mountWeb";
import { AuditScreen } from "./AuditScreen";

type ListArgs = FunctionArgs<typeof api.authorityEvents.list>;

const NOW = Date.now();
const HOUR = 60 * 60 * 1000;

const ROWS = [
  {
    _id: "ev_sso",
    _creationTime: NOW,
    kind: "sso_enforcement_changed",
    actor_user_id: "u_ada",
    actor_name: "Ada",
    team_id: "t1",
    workspace: "team:t1",
    detail: {
      before: { phase: "verified", client_secret_enc: "v1.zzz" },
      after: { phase: "enforced", client_secret_enc: "v1.yyy" },
    },
    created_at: NOW - HOUR,
  },
  {
    _id: "ev_share",
    _creationTime: NOW,
    kind: "share_link_minted",
    actor_user_id: "u_mo",
    actor_name: "Mo",
    conversation_id: "conv_1",
    workspace: "user:u_mo",
    share_token_hash: "abc123",
    detail: { after: { table: "conversations" } },
    created_at: NOW - 3 * 24 * HOUR,
  },
  {
    _id: "ev_old",
    _creationTime: NOW,
    kind: "team_member_added",
    actor_user_id: "u_ada",
    actor_name: "Ada",
    workspace: "team:t1",
    detail: {},
    created_at: NOW - 20 * 24 * HOUR,
  },
];

const calls: ListArgs[] = [];
afterEach(() => {
  calls.length = 0;
});

function serve(args: ListArgs) {
  calls.push(args);
  if (args.session && args.session !== "conv_1")
    return new Error("Session not found");
  return ROWS.filter(
    (r) =>
      (!args.kind || r.kind === args.kind) &&
      (!args.session || r.conversation_id === args.session) &&
      r.created_at >= (args.since ?? 0),
  ) as any;
}

const mount = (path = "/inbox", rows = serve) =>
  mountWeb(<AuditScreen />, {
    authenticated: true,
    path,
    setup: (backend) => backend.set(api.authorityEvents.list, rows),
  });

const ids = (container: HTMLElement) =>
  [...container.querySelectorAll("[data-audit-row]")].map((r) =>
    r.getAttribute("data-audit-row"),
  );

describe("AuditScreen", () => {
  test("renders the last week by default, newest first, with kind, actor and where", async () => {
    const { container } = await mount();
    expect(ids(container)).toEqual(["ev_sso", "ev_share"]);
    expect(calls.at(-1)?.since).toBeGreaterThan(NOW - 7 * 24 * HOUR - 5_000);
    const first = container.querySelector("[data-audit-row='ev_sso']")!;
    expect(
      first.querySelector("[data-audit-kind]")!.getAttribute("data-audit-kind"),
    ).toBe("sso_enforcement_changed");
    expect(first.querySelector("[data-audit-actor]")!.textContent).toBe("Ada");
    expect(
      container
        .querySelector("[data-audit-row='ev_share'] [data-audit-session]")!
        .getAttribute("href"),
    ).toBe("/conversation/conv_1");
    expect(container.querySelector("[data-audit-count]")!.textContent).toBe(
      "2",
    );
  });

  test("expanding a row shows the before and after with secrets redacted", async () => {
    const { container } = await mount();
    await act(async () =>
      container
        .querySelector<HTMLElement>("[data-audit-row='ev_sso']")!
        .click(),
    );
    const diff = container.querySelector("[data-audit-diff]")!;
    expect(
      [...diff.querySelectorAll("[data-audit-change]")].map((r) =>
        r.getAttribute("data-audit-change"),
      ),
    ).toEqual(["phase"]);
    expect(diff.textContent).toContain('"verified"');
    expect(diff.textContent).toContain('"enforced"');
    expect(container.textContent).not.toContain("v1.zzz");
  });

  test("kind, window and session filters query the server and sync to the URL", async () => {
    const { container, dom } = await mount("/inbox?tab=mine");
    const select = container.querySelector<HTMLSelectElement>(
      "[data-audit-kind-filter]",
    )!;
    expect([...select.options].map((o) => o.value)).toContain(
      "sso_recovery_bypass_changed",
    );
    await act(async () => {
      select.value = "sso_enforcement_changed";
      select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
    expect(calls.at(-1)?.kind).toBe("sso_enforcement_changed");
    expect(ids(container)).toEqual(["ev_sso"]);
    expect(dom.window.location.search).toBe(
      "?tab=mine&kind=sso_enforcement_changed",
    );

    await act(async () =>
      container
        .querySelector<HTMLElement>("[data-audit-window='all']")!
        .click(),
    );
    expect(calls.at(-1)?.since).toBeUndefined();
    await act(async () => {
      select.value = "";
      select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
    expect(ids(container)).toEqual(["ev_sso", "ev_share", "ev_old"]);
    expect(dom.window.location.search).toBe("?tab=mine&window=all");

    const input = container.querySelector<HTMLInputElement>(
      "[data-audit-session-filter]",
    )!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        dom.window.HTMLInputElement.prototype,
        "value",
      )!.set!;
      setter.call(input, "conv_1");
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    await act(async () => {
      input.form!.dispatchEvent(
        new dom.window.Event("submit", { bubbles: true, cancelable: true }),
      );
    });
    expect(calls.at(-1)?.session).toBe("conv_1");
    expect(ids(container)).toEqual(["ev_share"]);
    expect(dom.window.location.search).toBe(
      "?tab=mine&window=all&session=conv_1",
    );
  });

  test("a shared link opens with its filters", async () => {
    const { container } = await mount(
      "/inbox?kind=team_member_added&window=30d",
    );
    expect(calls.at(-1)?.kind).toBe("team_member_added");
    expect(ids(container)).toEqual(["ev_old"]);
    expect(
      container
        .querySelector<HTMLElement>("[data-audit-window='30d']")!
        .getAttribute("aria-checked"),
    ).toBe("true");
  });

  test("Export JSON downloads the shown rows, redacted", async () => {
    const { container, dom } = await mount();
    let blob: Blob | undefined;
    let fileName = "";
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const anchor = dom.window.HTMLAnchorElement.prototype;
    const originalClick = anchor.click;
    URL.createObjectURL = (b: Blob) => {
      blob = b;
      return "blob:audit";
    };
    URL.revokeObjectURL = () => {};
    anchor.click = function (this: HTMLAnchorElement) {
      fileName = this.download;
    };
    try {
      await act(async () =>
        container.querySelector<HTMLElement>("[data-audit-export]")!.click(),
      );
    } finally {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
      anchor.click = originalClick;
    }
    expect(fileName).toMatch(/^authority-audit-\d{4}-\d{2}-\d{2}\.json$/);
    const out = JSON.parse(await blob!.text());
    expect(out.count).toBe(2);
    expect(out.filters).toEqual({ kind: null, window: "7d", session: null });
    expect(out.events.map((e: { _id: string }) => e._id)).toEqual([
      "ev_sso",
      "ev_share",
    ]);
    const text = JSON.stringify(out);
    expect(text).not.toContain("v1.zzz");
    expect(text).not.toContain("abc123");
  });

  test("shows an empty state, and a refused session as not found", async () => {
    const { container } = await mount(
      "/inbox?window=24h&kind=team_member_added",
    );
    expect(container.querySelector("[data-audit-empty]")).not.toBeNull();
    expect(
      container.querySelector<HTMLButtonElement>("[data-audit-export]")!
        .disabled,
    ).toBe(true);
  });

  test("an unknown session shows not found instead of crashing", async () => {
    const { container } = await mount("/inbox?session=nope");
    expect(container.querySelector("[data-audit-error]")!.textContent).toBe(
      "Session not found",
    );
  });

  test("rows expand from the keyboard, and the session link does not toggle its row", async () => {
    const { container, dom } = await mount();
    const row = container.querySelector<HTMLElement>(
      "[data-audit-row='ev_sso']",
    )!;
    expect(row.tabIndex).toBe(0);
    await act(async () => {
      row.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
        }),
      );
    });
    expect(row.getAttribute("aria-expanded")).toBe("true");
    await act(async () => {
      row.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", { key: " ", bubbles: true }),
      );
    });
    expect(row.getAttribute("aria-expanded")).toBe("false");

    const link = container.querySelector<HTMLAnchorElement>(
      "[data-audit-row='ev_share'] [data-audit-session]",
    )!;
    link.addEventListener("click", (e) => e.preventDefault());
    await act(async () => link.click());
    expect(
      container
        .querySelector("[data-audit-row='ev_share']")!
        .getAttribute("aria-expanded"),
    ).toBe("false");
  });
});

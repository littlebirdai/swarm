import { describe, expect, test } from "bun:test";
import { act } from "react";
import { api } from "@codecast/convex/convex/_generated/api";
import type { FunctionReturnType } from "convex/server";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { SSO_PHASES, type SsoPhase } from "@codecast/policy/sso-state";
import { mountWeb } from "../../test-helpers/mountWeb";
import { SsoSettingsPanel } from "./SsoSettingsPanel";

type Config = NonNullable<
  FunctionReturnType<typeof api.teamSso.getTeamSsoConfig>
>;

const TEAM = "team_acme" as Id<"teams">;
const ADA = "user_ada" as Id<"users">;
const BO = "user_bo" as Id<"users">;
const NOW = Date.now();

function config(phase: SsoPhase, patch: Partial<Config> = {}): Config {
  const configured = phase !== "unconfigured";
  return {
    team_id: TEAM,
    phase,
    protocol: configured ? "oidc" : null,
    issuer_url: configured ? "https://idp.acme.dev/" : null,
    client_id: configured ? "codecast" : null,
    has_client_secret: configured,
    metadata_xml_sha256: null,
    domains: configured ? ["acme.dev"] : [],
    recovery_admins: configured ? [{ _id: ADA, name: "Ada" }] : [],
    verified_at: configured && phase !== "draft" ? NOW - 60_000 : null,
    bypass_until: phase === "recovery_bypass" ? NOW + 30 * 60_000 : null,
    updated_at: configured ? NOW - 60_000 : null,
    viewer_is_admin: true,
    viewer_is_recovery_admin: true,
    team_admins: [
      { _id: ADA, name: "Ada" },
      { _id: BO, name: "Bo" },
    ],
    ...patch,
  };
}

const later = <T,>(value: T) =>
  new Promise<T>((resolve) => setTimeout(() => resolve(value), 30));

const mount = (value: Config | Error, clock = false) =>
  mountWeb(<SsoSettingsPanel teamId={TEAM} />, {
    authenticated: true,
    clock,
    path: "/inbox",
    setup: (backend) => {
      backend.set(api.teamSso.getTeamSsoConfig, value);
      backend.mutation(api.teamSso.saveDraft, () =>
        later({
          phase: "draft" as const,
        }),
      );
      backend.action(api.teamSso.verifyConnection, () =>
        later({
          phase: "draft" as const,
          succeeded: false,
          detail: "the IdP answered 404",
        }),
      );
      backend.mutation(api.teamSso.setEnforcementMode, ({ mode }) =>
        later({ phase: mode }),
      );
      backend.mutation(api.teamSso.startRecoveryBypass, () =>
        later({
          phase: "recovery_bypass" as const,
          bypass_until: NOW + 3_600_000,
        }),
      );
      backend.mutation(api.teamSso.endRecoveryBypass, () =>
        later({
          phase: "enforced" as const,
        }),
      );
      backend.mutation(api.teamSso.disableSso, () =>
        later({
          phase: "unconfigured" as const,
        }),
      );
    },
  });

async function until(ready: () => boolean, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("The write did not settle");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const press = (container: HTMLElement, el: HTMLElement, toast: string) =>
  act(async () => {
    el.click();
    await until(
      () =>
        container.ownerDocument.body.textContent!.includes(toast) &&
        container
          .querySelector("[data-sso-panel]")!
          .getAttribute("aria-busy") === "false",
    );
  });

const button = (root: ParentNode, attr: string) =>
  root.querySelector<HTMLButtonElement>(`[${attr}]`);

const LABELS: Record<SsoPhase, string> = {
  unconfigured: "Unconfigured",
  draft: "Draft",
  verified: "Verified",
  optional: "Optional",
  enforced: "Enforced",
  recovery_bypass: "Recovery bypass",
};

describe("SsoSettingsPanel", () => {
  for (const phase of SSO_PHASES) {
    test(`renders the ${phase} phase`, async () => {
      const { container } = await mount(config(phase));
      const badge = container.querySelector("[data-sso-phase]")!;
      expect(badge.getAttribute("data-sso-phase")).toBe(phase);
      expect(badge.textContent).toStartWith(LABELS[phase]);
      expect(
        container
          .querySelector("[data-sso-recovery-count]")!
          .getAttribute("data-sso-recovery-count"),
      ).toBe(phase === "unconfigured" ? "0" : "1");
      const editable = phase !== "enforced";
      expect(container.querySelector("[data-sso-draft-form]") !== null).toBe(
        editable,
      );
      expect(button(container, "data-sso-disable") !== null).toBe(
        phase !== "unconfigured",
      );
      expect(button(container, "data-sso-bypass-start") !== null).toBe(
        phase === "enforced",
      );
      expect(button(container, "data-sso-bypass-end") !== null).toBe(
        phase === "recovery_bypass",
      );
    });
  }

  test("Enforce is disabled in draft and names why", async () => {
    const { container } = await mount(config("draft"));
    const enforce = button(container, "data-sso-enforce")!;
    expect(enforce.disabled).toBe(true);
    expect(enforce.textContent).toBe("Enforce: Verify first");
  });

  test("Enforce is disabled without a recovery admin", async () => {
    const { container } = await mount(
      config("verified", { recovery_admins: [] }),
    );
    const enforce = button(container, "data-sso-enforce")!;
    expect(enforce.disabled).toBe(true);
    expect(enforce.textContent).toBe("Enforce: Add a recovery admin");
  });

  test("Test connection asks the server to probe the IdP and shows why it failed", async () => {
    const { container, backend } = await mount(config("draft"));
    const verify = button(container, "data-sso-verify")!;
    expect(verify.textContent).toBe("Test connection");
    await press(container, verify, "the IdP answered 404");
    expect(backend.actions.map((a) => [a.name, a.args])).toEqual([
      ["teamSso:verifyConnection", { team_id: TEAM }],
    ]);
    expect(backend.mutations).toEqual([]);
  });

  test("Enforce is enabled once verified and goes through a review", async () => {
    const { container, backend, dom } = await mount(config("verified"));
    const enforce = button(container, "data-sso-enforce")!;
    expect(enforce.disabled).toBe(false);
    expect(enforce.textContent).toBe("Enforce SSO");
    await act(async () => enforce.click());
    expect(backend.mutations).toEqual([]);
    const confirm = dom.window.document.querySelector<HTMLButtonElement>(
      "[data-switch-confirm]",
    )!;
    expect(confirm.title).toBe("Enforce SSO");
    await press(container, confirm, "SSO enforced");
    expect(backend.mutations.map((m) => [m.name, m.args])).toEqual([
      ["teamSso:setEnforcementMode", { team_id: TEAM, mode: "enforced" }],
    ]);
  });

  test("enforced shows the bypass for recovery admins only", async () => {
    const { container } = await mount(
      config("enforced", { viewer_is_recovery_admin: false }),
    );
    const start = button(container, "data-sso-bypass-start")!;
    expect(start.disabled).toBe(true);
    expect(start.textContent).toBe("Bypass: recovery admins only");
    expect(button(container, "data-sso-enforce")).toBeNull();
  });

  test("a recovery admin starts the bypass after a review", async () => {
    const { container, backend, dom } = await mount(config("enforced"));
    const start = button(container, "data-sso-bypass-start")!;
    expect(start.disabled).toBe(false);
    await act(async () => start.click());
    const confirm = dom.window.document.querySelector<HTMLButtonElement>(
      "[data-switch-confirm]",
    )!;
    expect(confirm.title).toBe("Start bypass");
    await press(container, confirm, "Bypass open");
    expect(backend.mutations.map((m) => [m.name, m.args])).toEqual([
      ["teamSso:startRecoveryBypass", { team_id: TEAM }],
    ]);
  });

  test("recovery bypass shows a countdown and ends in one press", async () => {
    const { container, backend } = await mount(config("recovery_bypass"));
    expect(
      container.querySelector("[data-sso-bypass-left]")!.textContent,
    ).toMatch(/^(29|30)m \d{2}s$/);
    await press(
      container,
      button(container, "data-sso-bypass-end")!,
      "Bypass ended",
    );
    expect(backend.mutations.map((m) => [m.name, m.args])).toEqual([
      ["teamSso:endRecoveryBypass", { team_id: TEAM }],
    ]);
  });

  test("Save draft sends the form", async () => {
    const { container, backend, dom } = await mount(config("unconfigured"));
    const set = (el: HTMLInputElement, value: string) => {
      Object.getOwnPropertyDescriptor(
        dom.window.HTMLInputElement.prototype,
        "value",
      )!.set!.call(el, value);
      el.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    };
    await act(async () => {
      set(
        container.querySelector<HTMLInputElement>("[data-sso-issuer]")!,
        "https://acme.okta.com",
      );
      set(
        container.querySelector<HTMLInputElement>("[data-sso-domains]")!,
        "acme.dev, eu.acme.dev",
      );
    });
    await act(async () =>
      button(container, "data-sso-protocol='saml'")!.click(),
    );
    await act(async () =>
      button(container, `data-sso-recovery-admin='${BO}'`)!.click(),
    );
    await press(
      container,
      button(container, "data-sso-save-draft")!,
      "Draft saved",
    );
    expect(backend.mutations.map((m) => [m.name, m.args])).toEqual([
      [
        "teamSso:saveDraft",
        {
          team_id: TEAM,
          protocol: "saml",
          issuer_url: "https://acme.okta.com",
          domains: ["acme.dev", "eu.acme.dev"],
          recovery_admin_ids: [BO],
        },
      ],
    ]);
  });

  test("a member who is not an admin sees the state and no controls", async () => {
    const { container } = await mount(
      config("enforced", { viewer_is_admin: false, team_admins: [] }),
    );
    expect(container.querySelector("[data-sso-phase]")).not.toBeNull();
    expect(container.querySelector("[data-sso-actions]")).toBeNull();
    expect(container.querySelector("[data-sso-draft-form]")).toBeNull();
  });

  test("recovery bypass offers the draft form and no Enforce button", async () => {
    const { container } = await mount(config("recovery_bypass"));
    expect(container.querySelector("[data-sso-draft-form]")).not.toBeNull();
    expect(button(container, "data-sso-enforce")).toBeNull();
    expect(button(container, "data-sso-bypass-end")).not.toBeNull();
  });

  test("an open bypass turns back to Enforced when its time runs out", async () => {
    const { container, clock } = await mount(
      config("recovery_bypass", { bypass_until: Date.now() + 2_000 }),
      true,
    );
    const phase = () =>
      container
        .querySelector("[data-sso-phase]")!
        .getAttribute("data-sso-phase");
    expect(phase()).toBe("recovery_bypass");
    await clock!.advance(3_000);
    expect(phase()).toBe("enforced");
    expect(container.querySelector("[data-sso-bypass-left]")).toBeNull();
    expect(button(container, "data-sso-bypass-start")).not.toBeNull();
    expect(container.querySelector("[data-sso-draft-form]")).toBeNull();
  });

  test("an admin who is not a recovery admin cannot relax enforced SSO", async () => {
    const { container } = await mount(
      config("enforced", { viewer_is_recovery_admin: false }),
    );
    const optional = button(container, "data-sso-optional")!;
    expect(optional.disabled).toBe(true);
    expect(optional.textContent).toBe("Optional: recovery admins only");
    const disable = button(container, "data-sso-disable")!;
    expect(disable.disabled).toBe(true);
    expect(disable.textContent).toBe("Disable: recovery admins only");
  });

  test("a failed read shows an error, not a blank panel", async () => {
    const { container } = await mount(
      new Error("Could not find public function"),
    );
    expect(container.querySelector("[data-sso-error]")!.textContent).toBe(
      "Could not load",
    );
  });

  test("an admin who is not a recovery admin gets no draft form during a bypass", async () => {
    const { container } = await mount(
      config("recovery_bypass", { viewer_is_recovery_admin: false }),
    );
    expect(container.querySelector("[data-sso-draft-form]")).toBeNull();
    expect(button(container, "data-sso-disable")!.disabled).toBe(true);
  });

  test("a member does not see the recovery admins", async () => {
    const { container } = await mount(
      config("enforced", {
        viewer_is_admin: false,
        viewer_is_recovery_admin: false,
        recovery_admins: [],
        team_admins: [],
      }),
    );
    expect(container.querySelector("[data-sso-recovery-count]")).toBeNull();
  });

  test("clearing a saved client ID sends an empty one", async () => {
    const { container, backend, dom } = await mount(config("verified"));
    const input = container.querySelector<HTMLInputElement>(
      "input[aria-label='Client ID']",
    )!;
    expect(input.value).toBe("codecast");
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        dom.window.HTMLInputElement.prototype,
        "value",
      )!.set!.call(input, "");
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    await press(
      container,
      button(container, "data-sso-save-draft")!,
      "Draft saved",
    );
    expect(backend.mutations.map((m) => m.args)).toEqual([
      {
        team_id: TEAM,
        protocol: "oidc",
        issuer_url: "https://idp.acme.dev/",
        domains: ["acme.dev"],
        recovery_admin_ids: [ADA],
        client_id: "",
      },
    ]);
  });
});

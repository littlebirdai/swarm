import { ConvexAuthProvider } from "@convex-dev/auth/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { afterEach, expect, spyOn, test } from "bun:test";
import { useConvex } from "convex/react";
import { ConvexError } from "convex/values";
import { act } from "react";
import { Route, Routes } from "react-router";
import { CONVEX_URL } from "../lib/localAuth";
import { SSO_SESSION_KEY, rememberSsoSignIn } from "../lib/sso-sign-in";
import { expectPresent } from "../test-helpers/domExpect";
import { mountWeb } from "../test-helpers/mountWeb";
import Login from "../app/login/page";

function LoginRoute() {
  const client = useConvex();
  return (
    <ConvexAuthProvider
      client={client}
      storageNamespace={CONVEX_URL}
      storage={sessionStorage}
    >
      <Routes>
        <Route path="/login" element={<Login />} />
      </Routes>
    </ConvexAuthProvider>
  );
}

let restore: Array<() => void> = [];
afterEach(() => {
  for (const undo of restore) undo();
  restore = [];
});

const mount = (
  path: string,
  signIn: (args: any) => unknown = () => {
    throw new Error("unexpected sign-in");
  },
  before: () => void = () => {},
  refusedWith: RegExp | null = null,
) =>
  mountWeb(<LoginRoute />, {
    path,
    expectedConsoleErrors: refusedWith ? [refusedWith] : [],
    setup(backend) {
      sessionStorage.clear();
      before();
      backend.set(api.auth.signInProviders, { google: false });
      backend.action(api.auth.signIn, signIn as any);
    },
  });

const button = (label: string) =>
  Array.from(document.querySelectorAll("button")).find(
    (b) => b.textContent === label,
  ) ?? null;

test("an SSO error from the callback is shown on the open SSO form", async () => {
  const web = await mount("/login?sso_error=domain_mismatch");
  expect(web.container.querySelector("#sso-email")).not.toBeNull();
  expect(web.container.querySelector("#sso-error")?.textContent).toBe(
    "Your identity provider signed in an email from another domain.",
  );
});

test("Continue remembers a binding and leaves for the SSO start route", async () => {
  const web = await mount("/login?return_to=%2Fdocs");
  const assign = spyOn(window.location, "assign").mockImplementation(() => {});
  restore.push(() => assign.mockRestore());
  const open = button("Sign in with SSO");
  expectPresent(open);
  await act(async () => open.click());
  const input = web.container.querySelector<HTMLInputElement>("#sso-email")!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;
    setter.call(input, "ada@acme.dev");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () =>
    web.container
      .querySelector<HTMLFormElement>('form[aria-label="Sign in with SSO"]')!
      .requestSubmit(),
  );
  const pending = JSON.parse(sessionStorage.getItem(SSO_SESSION_KEY)!);
  expect(pending.returnTo).toBe("/docs");
  expect(pending.binding.length).toBeGreaterThanOrEqual(43);
  expect(assign).toHaveBeenCalledTimes(1);
  const target = new URL(String(assign.mock.calls[0]![0]));
  expect(target.pathname).toBe("/auth/sso/start");
  expect(target.searchParams.get("email")).toBe("ada@acme.dev");
  expect(target.searchParams.get("binding")).toBe(pending.binding);
});

test("a returned grant is redeemed once through the sso provider with the remembered binding", async () => {
  const web = await mount(
    "/login?sso_grant=" + "g".repeat(43),
    () => {
      throw new ConvexError({ code: "sso_grant_invalid" });
    },
    () =>
      rememberSsoSignIn(sessionStorage, {
        binding: "b".repeat(43),
        returnTo: "/docs",
      }),
    /sso_grant_invalid/,
  );
  await act(async () => {});
  expect(web.backend.actions).toEqual([
    {
      name: "auth:signIn",
      args: {
        provider: "sso",
        params: { grant: "g".repeat(43), binding: "b".repeat(43) },
      },
    },
  ]);
  expect(sessionStorage.getItem(SSO_SESSION_KEY)).toBeNull();
  expect(web.container.querySelector("#sso-error")?.textContent).toBe(
    "This single sign-on link is not valid. Start again.",
  );
});

test("a grant without a remembered binding is not redeemed", async () => {
  const web = await mount("/login?sso_grant=" + "g".repeat(43));
  await act(async () => {});
  expect(web.backend.actions).toEqual([]);
  expect(web.container.querySelector("#sso-error")?.textContent).toBe(
    "This single sign-on link is not valid. Start again.",
  );
});

test("a password sign-in refused by enforced SSO says to use SSO", async () => {
  const web = await mount(
    "/login",
    () => {
      throw new ConvexError({
        code: "sso_required",
        message: "Your team requires single sign-on for this email.",
      });
    },
    undefined,
    /sso_required/,
  );
  const set = (selector: string, value: string) => {
    const input = web.container.querySelector<HTMLInputElement>(selector)!;
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  await act(async () => {
    set("#email", "mo@acme.dev");
    set("#password", "correct-horse-battery");
  });
  await act(async () =>
    web.container
      .querySelector<HTMLFormElement>("form:not([aria-label])")!
      .requestSubmit(),
  );
  await act(async () => {});
  expect(web.backend.actions).toMatchObject([
    { name: "auth:signIn", args: { provider: "password" } },
  ]);
  expect(web.container.querySelector("#auth-error")?.textContent).toBe(
    "Your team requires single sign-on for this email. Use Sign in with SSO.",
  );
});

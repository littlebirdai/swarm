import { useRef, useState, type FormEvent } from "react";
import { useSearchParams } from "next/navigation";
import { useAuthActions } from "@convex-dev/auth/react";
import { Button } from "./ui/button";
import { useMountEffect } from "../hooks/useMountEffect";
import { leaveTo } from "../hooks/useEmailAuth";
import { getConvexUrl } from "../lib/convexUrl";
import {
  newSsoBinding,
  rememberSsoSignIn,
  ssoErrorCode,
  ssoErrorMessage,
  ssoStartUrl,
  takeSsoSignIn,
} from "../lib/sso-sign-in";
import { safeReturnTo } from "../app/login/returnTo";

export function SsoSignIn({
  redirectTo,
  initialEmail = "",
}: {
  redirectTo: string;
  initialEmail?: string;
}) {
  const searchParams = useSearchParams();
  const grant = searchParams.get("sso_grant");
  const startError = searchParams.get("sso_error");
  const { signIn } = useAuthActions();
  const [open, setOpen] = useState(!!startError || !!grant);
  const [email, setEmail] = useState(initialEmail);
  const [error, setError] = useState(
    startError ? ssoErrorMessage(startError) : "",
  );
  const [busy, setBusy] = useState(!!grant);
  const redeemed = useRef(false);

  useMountEffect(() => {
    if (!grant || redeemed.current) return;
    redeemed.current = true;
    const pending = takeSsoSignIn(window.sessionStorage);
    if (!pending) {
      setError(ssoErrorMessage("sso_grant_invalid"));
      setBusy(false);
      return;
    }
    signIn("sso", { grant, binding: pending.binding })
      .then(() => leaveTo(safeReturnTo(pending.returnTo, "/inbox")))
      .catch((err: unknown) => {
        setError(ssoErrorMessage(ssoErrorCode(err) ?? "sso_grant_invalid"));
        setBusy(false);
      });
  });

  const start = (e: FormEvent) => {
    e.preventDefault();
    const binding = newSsoBinding();
    rememberSsoSignIn(window.sessionStorage, { binding, returnTo: redirectTo });
    setBusy(true);
    window.location.assign(ssoStartUrl(getConvexUrl(), email, binding));
  };

  if (!open)
    return (
      <Button
        variant="outline"
        size="lg"
        type="button"
        className="w-full"
        onClick={() => setOpen(true)}
      >
        Sign in with SSO
      </Button>
    );

  return (
    <form onSubmit={start} aria-label="Sign in with SSO">
      <label
        htmlFor="sso-email"
        className="block text-sm font-medium text-sol-text-muted mb-2"
      >
        Work email
      </label>
      <div className="flex gap-2">
        <input
          id="sso-email"
          name="sso-email"
          type="email"
          autoComplete="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? "sso-error" : undefined}
          placeholder="you@company.com"
          className="flex-1 min-w-0 px-4 py-3 bg-sol-bg/50 border border-sol-border rounded-lg text-sol-text placeholder-sol-text-dim focus:outline-none focus:ring-2 focus:ring-sol-cyan/50 focus:border-transparent transition-all"
        />
        <Button variant="amber" size="lg" type="submit" disabled={busy}>
          {busy ? "Signing in..." : "Continue"}
        </Button>
      </div>
      {error && (
        <p
          id="sso-error"
          role="alert"
          className="mt-3 rounded-md border border-sol-red/40 bg-sol-red/10 px-3 py-2 text-sm text-sol-text text-center"
        >
          {error}
        </p>
      )}
    </form>
  );
}

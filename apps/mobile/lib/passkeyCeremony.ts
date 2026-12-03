import {
  addPasskeyWithPresence,
  confirmPresenceWithPasskey,
  type PasskeyAdapter,
  type PasskeyBegun,
  type PasskeyErrorText,
  type PasskeysUnconfigured,
} from "@platform/auth/native";
import type { PresenceAction, PresenceGrant } from "@codecast/secrets/secrets";

export type Begun = PasskeyBegun<PresenceGrant>;
export type NativePasskeyDeps = PasskeyAdapter<PresenceAction, PresenceGrant>;

export { PASSKEYS_UNCONFIGURED as UNCONFIGURED } from "@platform/auth/native";

const ERROR_TEXT: PasskeyErrorText = {
  byCode: {
    NoCredentials: "No Codecast passkey on this phone",
    CredentialAlreadyExists: "This phone already has a Codecast passkey",
    TimedOut: "Touch ID timed out",
  },
  fallback: "Touch ID did not finish",
};

export function confirmPresenceNative(
  action: PresenceAction,
  target: string,
  deps: NativePasskeyDeps,
): Promise<PresenceGrant | null | PasskeysUnconfigured> {
  return confirmPresenceWithPasskey(action, target, deps, ERROR_TEXT);
}

export function addPasskeyNative(
  hasPasskeys: boolean,
  deps: NativePasskeyDeps,
): Promise<boolean | PasskeysUnconfigured> {
  return addPasskeyWithPresence(
    hasPasskeys,
    { action: "add_passkey", target: "self" },
    deps,
    ERROR_TEXT,
  );
}

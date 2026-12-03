import { expect, test } from "bun:test";
import {
  COMPUTER_PERMISSION_KINDS,
  OS_PERMISSION_KINDS,
  PERMISSION_READINESS,
  asReadiness,
  authorizationStatusToReadiness,
  mediaStatusToReadiness,
} from "@codecast/desktop-contract/os-permissions";

test("the shell reads four kinds of its own and two of the computer helper", () => {
  expect([...OS_PERMISSION_KINDS]).toEqual([
    "notifications",
    "microphone",
    "camera",
    "screen",
  ]);
  expect([...COMPUTER_PERMISSION_KINDS]).toEqual([
    "computerAccessibility",
    "computerScreen",
  ]);
});

test("a value outside the readiness vocabulary reads as unknown", () => {
  for (const value of PERMISSION_READINESS)
    expect(asReadiness(value)).toBe(value);
  for (const value of [undefined, null, "", "denied", 1, {}])
    expect(asReadiness(value)).toBe("unknown");
});

test("UNAuthorizationStatus maps onto readiness", () => {
  expect(authorizationStatusToReadiness(0)).toBe("ask");
  expect(authorizationStatusToReadiness(1)).toBe("off");
  for (const status of [2, 3, 4])
    expect(authorizationStatusToReadiness(status)).toBe("granted");
  expect(authorizationStatusToReadiness(-1)).toBe("unknown");
  expect(authorizationStatusToReadiness("2")).toBe("unknown");
});

test("the media access vocabulary maps onto readiness", () => {
  expect(mediaStatusToReadiness("granted")).toBe("granted");
  expect(mediaStatusToReadiness("not-determined")).toBe("ask");
  expect(mediaStatusToReadiness("denied")).toBe("off");
  expect(mediaStatusToReadiness("restricted")).toBe("off");
  expect(mediaStatusToReadiness("unknown")).toBe("unknown");
  expect(mediaStatusToReadiness(undefined)).toBe("unknown");
});

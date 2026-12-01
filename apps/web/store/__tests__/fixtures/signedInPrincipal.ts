import {
  AUTH_JWT_STORAGE_KEY,
  issueFakeToken,
  mapStorage,
} from "./fakeAuthToken";

export const TEST_PRINCIPAL = "userA";

export function installSignedInPrincipal(principalId = TEST_PRINCIPAL): void {
  if (typeof (globalThis as any).localStorage === "undefined")
    (globalThis as any).localStorage = mapStorage();
  localStorage.setItem(AUTH_JWT_STORAGE_KEY, issueFakeToken(principalId));
}

installSignedInPrincipal();

import * as SecureStore from "expo-secure-store";
import {
  CONVEX_AUTH_JWT_KEY,
  namespacedAuthKey,
  parseAccessIdentity,
} from "@platform/auth/native";
import { setCachePrincipalSource } from "@codecast/web/store/idb-cache";
import { CONVEX_URL } from "./convex";

export function convexAuthStorageKey(key: string): string {
  return namespacedAuthKey(key, CONVEX_URL);
}

export function installCachePrincipal(): void {
  setCachePrincipalSource(() => {
    const token = SecureStore.getItem(
      convexAuthStorageKey(CONVEX_AUTH_JWT_KEY),
    );
    if (token == null) return { principal: null, tokenState: "absent" };
    const identity = parseAccessIdentity(token);
    return identity
      ? { principal: identity.principalId, tokenState: "named" }
      : { principal: null, tokenState: "unparsable" };
  });
}

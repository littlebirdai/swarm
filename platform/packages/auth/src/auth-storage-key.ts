export const CONVEX_AUTH_JWT_KEY = "__convexAuthJWT";

export function authStorageNamespace(convexUrl: string): string {
  return convexUrl.replace(/[^a-zA-Z0-9]/g, "");
}

export function namespacedAuthKey(key: string, convexUrl: string): string {
  return `${key}_${authStorageNamespace(convexUrl)}`;
}

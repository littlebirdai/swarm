import { POLICY_EXCLUDED_SESSION } from "./config/managedPolicy.js";

export function isSessionRefusal(error: string): boolean {
  return (
    error.includes("Session moved to another account") ||
    error.includes("Session deleted by its owner") ||
    error.includes(POLICY_EXCLUDED_SESSION)
  );
}

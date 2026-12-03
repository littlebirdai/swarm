import { createAuthReturn } from "@platform/auth/web";

export const { noteAuthLeave, takeAuthReturn } = createAuthReturn({
  storageKey: "cc.authReturn",
});

import { createOAuthStartFlag } from "@platform/auth/web";

export const OAUTH_STARTED_KEY = "swarm-oauth-started";

export const { markOAuthStarted, oauthJustFailed } = createOAuthStartFlag({
  storageKey: OAUTH_STARTED_KEY,
});

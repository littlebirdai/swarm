import { getDesktopWindowRole } from "./desktop";

export type HandoffOfferWindowFacts = {
  focused: boolean;
  appFocused: boolean;
  syncHost: boolean;
};

export function handoffOfferWindowOwns(f: HandoffOfferWindowFacts): boolean {
  if (f.focused) return true;
  if (f.appFocused) return false;
  return f.syncHost;
}

export function ownsHandoffOffer(syncHost: boolean): boolean {
  return handoffOfferWindowOwns({
    focused: typeof document === "undefined" || document.hasFocus(),
    appFocused: getDesktopWindowRole().appFocused,
    syncHost,
  });
}

import type { OpenBillingPage } from "./billing";

export const leaveForBillingPage: OpenBillingPage = (url) =>
  window.location.assign(url);

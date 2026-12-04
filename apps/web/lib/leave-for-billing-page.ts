import type { OpenBillingPage } from "@codecast/client-hooks/billing";

export const leaveForBillingPage: OpenBillingPage = (url) =>
  window.location.assign(url);

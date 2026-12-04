import { isDesktopShell, openExternalUrl } from "./desktop";

export function openConnectUrl(url: string, sameTab = false): void {
  if (sameTab && !isDesktopShell()) window.location.assign(url);
  else openExternalUrl(url);
}

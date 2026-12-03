export const APP_CHANNEL_PREFIX = "app:";

export function appChannel(name) {
  return `${APP_CHANNEL_PREFIX}${name}`;
}

export const SHARE_CURSORS_CHANNEL = "share-cursors";
export const BROWSER_PANE_CHANNEL = "browser-pane";
export const BROWSER_PANE_CAPABILITIES_CHANNEL = "browser-pane-capabilities";
export const AGENT_DOCK_CHANNEL_PREFIX = "agentDock";

export function agentDockChannel(verb) {
  return `${AGENT_DOCK_CHANNEL_PREFIX}.${verb}`;
}

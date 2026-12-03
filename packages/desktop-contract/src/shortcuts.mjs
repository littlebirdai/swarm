export const DEFAULT_SHORTCUTS = {
  toggleWindow: "CommandOrControl+Alt+Space",
  togglePalette: "Control+Alt+Space",
  newSession: "Control+Shift+N",
  toggleEnv: "CommandOrControl+Alt+L",
  toggleAgentDock: "Control+Alt+A",
};

export const SHORTCUT_KEYS = Object.keys(DEFAULT_SHORTCUTS);

const LEGACY_COMPOSE_KEY = "toggleCompose";
const LEGACY_COMPOSE_DEFAULT = "CommandOrControl+Alt+N";

export function isShortcutKey(key) {
  return (
    typeof key === "string" &&
    Object.prototype.hasOwnProperty.call(DEFAULT_SHORTCUTS, key)
  );
}

export function mergeShortcuts(persisted) {
  const merged = { ...DEFAULT_SHORTCUTS, ...persisted };
  const legacy = merged[LEGACY_COMPOSE_KEY];
  if (
    legacy &&
    legacy !== LEGACY_COMPOSE_DEFAULT &&
    persisted?.newSession === undefined
  ) {
    merged.newSession = legacy;
  }
  delete merged[LEGACY_COMPOSE_KEY];
  return merged;
}

export function diffOverrides(shortcuts) {
  const overrides = {};
  for (const [key, acc] of Object.entries(shortcuts)) {
    if (!isShortcutKey(key)) continue;
    if (acc !== DEFAULT_SHORTCUTS[key]) overrides[key] = acc;
  }
  return overrides;
}

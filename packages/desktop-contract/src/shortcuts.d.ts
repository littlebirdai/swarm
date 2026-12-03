export type ShortcutKey =
  | "toggleWindow"
  | "togglePalette"
  | "newSession"
  | "toggleEnv"
  | "toggleAgentDock";

export type ShortcutMap = Record<ShortcutKey, string>;

export declare const DEFAULT_SHORTCUTS: Readonly<ShortcutMap>;

export declare const SHORTCUT_KEYS: readonly ShortcutKey[];

export declare function isShortcutKey(key: unknown): key is ShortcutKey;

export declare function mergeShortcuts(
  persisted: Record<string, string> | null | undefined,
): ShortcutMap & Record<string, string>;

export declare function diffOverrides(
  shortcuts: Record<string, string>,
): Partial<ShortcutMap>;

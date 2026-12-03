import { StyleSheet } from "react-native";
import { useSyncExternalStore } from "react";
import { MOBILE_TAB_BAR_STYLE } from "@codecast/render/mobileTabsStyle";
import {
  MOBILE_CHIP_HEIGHT,
  MOBILE_CHIP_STYLE,
} from "@codecast/render/mobileSessionStyle";
import { ModernPalettes } from "./modernPalette";
import { SOLARIZED, type AppPalette } from "@platform/design/palettes";

export const SolarizedLight: Palette = SOLARIZED.light;
export const SolarizedDark: Palette = SOLARIZED.dark;

export type Palette = AppPalette;
export type ColorScheme = "light" | "dark";

export const Palettes: Record<ColorScheme, Palette> = {
  light: SolarizedLight,
  dark: SolarizedDark,
};

export { mixHex } from "@platform/design/palettes";

/** Which palette and faces the app wears. `classic` is codecast's Solarized
 *  and JetBrains Mono (shown as Mono); `modern` is the web's default Modern style: the
 *  default theme's palette (constants/modernPalette.ts) and Instrument Sans for the
 *  interface, with code-like text kept mono (constants/fonts.ts). Which one a
 *  device wears is lib/mobileLook.ts's decision. */
export type Look = "classic" | "modern";

/** The palette a scheme and a look resolve to. */
export function paletteFor(
  scheme: ColorScheme,
  look: Look = "classic",
): Palette {
  return look === "modern" ? ModernPalettes[scheme] : Palettes[scheme];
}

// The active scheme is a tiny external store. The root layout publishes the
// resolved preference (Settings choice, else the OS setting) into it, and
// every screen subscribes through useTheme() so a flip re-renders the tree.
// The look rides the same store: the root publishes it (lib/mobileLook), and
// a flip repaints the tree the way a scheme flip does.
let activeScheme: ColorScheme = "light";
let activeLook: Look = "classic";
const listeners = new Set<() => void>();

export function getActiveScheme(): ColorScheme {
  return activeScheme;
}

export function getActiveLook(): Look {
  return activeLook;
}

export function setActiveScheme(next: ColorScheme) {
  if (next === activeScheme) return;
  activeScheme = next;
  listeners.forEach((listener) => listener());
}

export function setActiveLook(next: Look) {
  if (next === activeLook) return;
  activeLook = next;
  listeners.forEach((listener) => listener());
}

/** Look and scheme as one value, so a subscriber re-renders on either. */
export function appearanceKey(): string {
  return `${activeLook}:${activeScheme}`;
}

function subscribeScheme(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// A frozen view whose every property resolves against the current scheme at
// read time. Module-scope code can hold a reference forever; the value it
// reads is always the active palette's.
function liveView<T extends object>(resolve: () => T, keys: (keyof T)[]): T {
  const view = {} as T;
  for (const key of keys) {
    Object.defineProperty(view, key, {
      enumerable: true,
      get: () => resolve()[key],
    });
  }
  return Object.freeze(view);
}

// Live palette: `Theme.bg` is the active scheme's background at the moment
// the expression runs. Reads inside a render body follow the scheme as long as
// the component re-renders on a flip — call useTheme() for that.
export const Theme: Palette = liveView(
  () => paletteFor(activeScheme, activeLook),
  Object.keys(SolarizedLight) as (keyof Palette)[],
);

// Module-scope style sheets capture colour values when the module evaluates,
// so a plain StyleSheet.create({ color: Theme.text }) would bake the light
// palette forever. themedStyles builds one sheet per scheme (lazily) and hands
// back a live view, so `styles.row` read during render is the active scheme's
// row style. Name the factory parameter `Theme` to keep the body unchanged.
// The builder also gets the look, for a style whose shape (not only its
// colour) differs under Modern. One sheet per look and scheme.
export function themedStyles<T extends StyleSheet.NamedStyles<T>>(
  build: (theme: Palette, look: Look) => T,
): T {
  const sheets: Record<string, T> = {};
  const sheetFor = (scheme: ColorScheme, look: Look): T =>
    (sheets[`${look}:${scheme}`] ??= build(paletteFor(scheme, look), look));
  return liveView(
    () => sheetFor(activeScheme, activeLook),
    Object.keys(sheetFor("light", "classic")) as (keyof T)[],
  );
}

// Re-renders on a look flip too: every themed read (Theme, themedStyles)
// changes with it, and this is the hook those readers already call.
export function useActiveScheme(): ColorScheme {
  useSyncExternalStore(subscribeScheme, appearanceKey, appearanceKey);
  return activeScheme;
}

export function useActiveLook(): Look {
  useSyncExternalStore(subscribeScheme, appearanceKey, appearanceKey);
  return activeLook;
}

/** Look and scheme as one key, for a memo or a list's extraData that holds
 *  rows painted from the palette. */
export function useAppearanceKey(): string {
  return useSyncExternalStore(subscribeScheme, appearanceKey, appearanceKey);
}

// Subscribes the calling component to scheme flips and returns the live
// palette. Every component that reads Theme or a themedStyles sheet in its
// render calls this, otherwise it repaints in the new scheme only when
// something else re-renders it.
export function useTheme(): Palette {
  useActiveScheme();
  return Theme;
}

// The tab bar's fixed height (its own paddingBottom absorbs the home
// indicator, so this is the full box). Overlays that float above the tab bar
// (the in-call pill) offset by THIS, not by insets.bottom + a guess.
export const TAB_BAR_HEIGHT = MOBILE_TAB_BAR_STYLE.height;

export const Spacing = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 20,
  xxl: 24,
  xxxl: 32,
};

export const FontSize = {
  xs: 10,
  sm: 12,
  md: 14,
  lg: 16,
  xl: 18,
  xxl: 20,
  title: 24,
};

export const BorderRadius = {
  sm: 4,
  md: 8,
  lg: 12,
  xl: 16,
  pill: 999,
};

// Chrome text (headers, footers, chips) caps Dynamic Type scaling so large
// accessibility text sizes don't blow up the app shell; message content still
// scales freely. Pass as maxFontSizeMultiplier on chrome <Text> nodes.
export const CHROME_FONT_CAP = 1.2;

// One shell for every metadata chip in the app chrome (session header strip,
// device chip, model switcher, footer status): identical fixed height, radius,
// padding, border weight and text size — only the tint changes. The fixed
// height keeps mixed content (icons, text, dots) on one optical line.
export const CHIP_HEIGHT = MOBILE_CHIP_HEIGHT;
export const chipShell = {
  ...MOBILE_CHIP_STYLE.shell,
  borderWidth: StyleSheet.hairlineWidth,
} as const;
export const chipText = MOBILE_CHIP_STYLE.text;
export const chipTint = (color: string) => ({
  borderColor: color + "40",
  backgroundColor: color + "14",
});
// A chip that sits in a row of peers: neutral outline, color left to its icon.
export const chipQuiet = (theme: Palette) => ({
  borderColor: theme.border,
  backgroundColor: "transparent",
});

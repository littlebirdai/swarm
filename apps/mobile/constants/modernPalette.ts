import { DEFAULT_THEME } from "@codecast/web/lib/theme/builtinThemes";
import { modernPalette } from "@platform/design/palettes";
import type { ColorScheme, Palette } from "./Theme";

export const ModernPalettes: Record<ColorScheme, Palette> = {
  light: modernPalette("light", DEFAULT_THEME.light, DEFAULT_THEME.dark),
  dark: modernPalette("dark", DEFAULT_THEME.dark, DEFAULT_THEME.dark),
};

// Codecast's app palettes as plain hex objects: the Solarized classic look,
// the derivation of the Modern look from a theme's tokens, and the label
// hues. No DOM, no CSS: a native app (Hermes) reads these directly, and the
// web maps the same keys onto its own literal class names.
import type { Theme } from "./tokens";

export type AppPalette = {
  bg: string;
  bgAlt: string;
  /** Inset panel surface (tool output, code blocks): bg mixed 40% into bgAlt. */
  bgInset: string;
  bgHighlight: string;
  /** Elevated card surface that lifts pills and cards off the page. */
  card: string;
  cardHover: string;
  border: string;
  borderLight: string;
  text: string;
  textSecondary: string;
  textMuted: string;
  textDim: string;
  textMuted0: string;
  accent: string;
  accentAmber: string;
  userBubble: string;
  userBubbleText: string;
  assistantBubble: string;
  assistantBubbleText: string;
  green: string;
  greenBright: string;
  yellow: string;
  cyan: string;
  magenta: string;
  violet: string;
  orange: string;
  red: string;
  blue: string;
  activeBadge: string;
  activeBadgeText: string;
  tabActive: string;
  tabInactive: string;
  cardBg: string;
  cardBorder: string;
  inputBg: string;
  inputBorder: string;
  inputPlaceholder: string;
  headerBg: string;
  footerBg: string;
};

const SOLARIZED_ACCENTS = {
  accent: "#b58900",
  accentAmber: "#d97706",
  green: "#859900",
  greenBright: "#10b981",
  yellow: "#b58900",
  cyan: "#2aa198",
  magenta: "#d33682",
  violet: "#6c71c4",
  orange: "#cb4b16",
  red: "#dc322f",
  blue: "#268bd2",
  activeBadge: "#10b981",
} as const;

export const SOLARIZED: Record<Theme, AppPalette> = {
  light: {
    ...SOLARIZED_ACCENTS,
    bg: "#FBF5E2",
    bgAlt: "#eee8d5",
    bgInset: "#f3edda",
    bgHighlight: "#e4ddc8",
    card: "#ffffff",
    cardHover: "#fffdf6",
    border: "#93a1a1",
    borderLight: "#c5c8c6",
    text: "#002b36",
    textSecondary: "#073642",
    textMuted: "#586e75",
    textDim: "#657b83",
    textMuted0: "#839496",
    userBubble: "#268bd2",
    userBubbleText: "#ffffff",
    assistantBubble: "#073642",
    assistantBubbleText: "#fdf6e3",
    activeBadgeText: "#ffffff",
    tabActive: "#002b36",
    tabInactive: "#839496",
    cardBg: "#eee8d5",
    cardBorder: "#c5c8c6",
    inputBg: "#FBF5E2",
    inputBorder: "#93a1a1",
    inputPlaceholder: "#839496",
    headerBg: "#eee8d5",
    footerBg: "#eee8d5",
  },
  dark: {
    ...SOLARIZED_ACCENTS,
    bg: "#002b36",
    bgAlt: "#073642",
    bgInset: "#04323d",
    bgHighlight: "#094959",
    card: "#08404e",
    cardHover: "#0a4c5d",
    border: "#586e75",
    borderLight: "#094959",
    text: "#fdf6e3",
    textSecondary: "#eee8d5",
    textMuted: "#93a1a1",
    textDim: "#657b83",
    textMuted0: "#839496",
    userBubble: "#268bd2",
    userBubbleText: "#fdf6e3",
    assistantBubble: "#073642",
    assistantBubbleText: "#fdf6e3",
    activeBadgeText: "#fdf6e3",
    tabActive: "#fdf6e3",
    tabInactive: "#657b83",
    cardBg: "#073642",
    cardBorder: "#586e75",
    inputBg: "#073642",
    inputBorder: "#586e75",
    inputPlaceholder: "#657b83",
    headerBg: "#073642",
    footerBg: "#073642",
  },
};

/** `a` mixed with `b`, `pct` percent of `a`, as hex: CSS color-mix in srgb. */
export function mixHex(a: string, pct: number, b: string): string {
  const rgb = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const [x, y] = [rgb(a), rgb(b)];
  return (
    "#" +
    x
      .map((v, i) =>
        Math.round((v * pct + y[i]! * (100 - pct)) / 100)
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")
  );
}

/** The theme tokens the Modern look is derived from (a codecast theme's palette). */
export type ModernToken =
  | "bg"
  | "bg-alt"
  | "card"
  | "border"
  | "text"
  | "text-muted"
  | "text-dim"
  | "red"
  | "orange"
  | "amber"
  | "yellow"
  | "green"
  | "cyan"
  | "blue"
  | "violet"
  | "magenta";

export type ModernTokens = Readonly<Partial<Record<ModernToken, string>>>;

function tokenReader(tokens: ModernTokens | undefined, fallback: string): (t: ModernToken) => string {
  return (t) => tokens?.[t] ?? fallback;
}

/**
 * The Modern look's palette, from one scheme's theme tokens. The derived
 * surfaces are the same color-mix values the web computes over those tokens.
 * `night` is the dark scheme's tokens: the call pill and the recording notice
 * sit on a dark surface in both schemes. A missing token falls back to a
 * neutral, so a partial theme never throws at boot.
 */
export function modernPalette(scheme: Theme, tokens: ModernTokens | undefined, night: ModernTokens | undefined): AppPalette {
  const dark = scheme === "dark";
  const v = tokenReader(tokens, dark ? "#000000" : "#ffffff");
  const n = tokenReader(night, "#000000");
  const bg = v("bg");
  const bgAlt = v("bg-alt");
  const card = v("card");
  const border = v("border");
  const text = v("text");
  return {
    bg,
    bgAlt,
    bgInset: mixHex(bg, 40, bgAlt),
    bgHighlight: mixHex(text, 6, bgAlt),
    card,
    cardHover: mixHex(text, 3, card),
    border,
    borderLight: border,
    text,
    textSecondary: mixHex(text, 88, bg),
    textMuted: v("text-muted"),
    textDim: v("text-dim"),
    textMuted0: v("text-muted"),
    accent: v("cyan"),
    accentAmber: v("amber"),
    userBubble: mixHex(text, 30, bg),
    userBubbleText: text,
    assistantBubble: n("bg-alt"),
    assistantBubbleText: n("text"),
    green: v("green"),
    greenBright: v("green"),
    yellow: v("yellow"),
    cyan: v("cyan"),
    magenta: v("magenta"),
    violet: v("violet"),
    orange: v("orange"),
    red: v("red"),
    blue: v("blue"),
    activeBadge: v("green"),
    activeBadgeText: dark ? bg : card,
    tabActive: text,
    tabInactive: v("text-dim"),
    cardBg: card,
    cardBorder: border,
    inputBg: card,
    inputBorder: border,
    inputPlaceholder: v("text-dim"),
    headerBg: bgAlt,
    footerBg: bgAlt,
  };
}

/** The hues a label can wear. Each is one Tailwind hue on the web. */
export const LABEL_HUES = [
  "red",
  "blue",
  "cyan",
  "amber",
  "indigo",
  "slate",
  "pink",
  "orange",
  "yellow",
  "green",
  "rose",
  "neutral",
  "teal",
  "lime",
  "fuchsia",
  "emerald",
  "violet",
] as const;

export type LabelHue = (typeof LABEL_HUES)[number];

/** A label's dot color as hex: Tailwind's 500 shade, and 600 for lime. */
export const LABEL_HUE_HEX: Record<LabelHue, string> = {
  red: "#ef4444",
  blue: "#3b82f6",
  cyan: "#06b6d4",
  amber: "#f59e0b",
  indigo: "#6366f1",
  slate: "#64748b",
  pink: "#ec4899",
  orange: "#f97316",
  yellow: "#eab308",
  green: "#22c55e",
  rose: "#f43f5e",
  neutral: "#737373",
  teal: "#14b8a6",
  lime: "#65a30d",
  fuchsia: "#d946ef",
  emerald: "#10b981",
  violet: "#8b5cf6",
};

/** The labels with a fixed meaning, and the hue each one wears. */
export const SEMANTIC_LABEL_HUES = {
  bug: "red",
  feature: "blue",
  improvement: "cyan",
  refactor: "amber",
  docs: "indigo",
  infra: "slate",
  design: "pink",
  perf: "orange",
  security: "yellow",
  testing: "green",
  urgent: "rose",
  blocked: "neutral",
} as const satisfies Record<string, LabelHue>;

/**
 * The hues any other label name hashes onto, in slot order. Neighbors
 * contrast, so a collision that probes to the next slot gets a distinct hue.
 */
export const HASH_LABEL_HUES = [
  "red",
  "teal",
  "amber",
  "blue",
  "lime",
  "fuchsia",
  "emerald",
  "indigo",
  "orange",
  "cyan",
  "rose",
  "violet",
] as const satisfies readonly LabelHue[];

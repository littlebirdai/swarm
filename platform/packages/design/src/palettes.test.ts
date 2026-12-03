import { describe, expect, test } from "bun:test";
import {
  HASH_LABEL_HUES,
  LABEL_HUE_HEX,
  LABEL_HUES,
  SEMANTIC_LABEL_HUES,
  SOLARIZED,
  mixHex,
  modernPalette,
  type ModernTokens,
} from "./palettes";

const HEX6 = /^#[0-9a-f]{6}$/i;

const LIGHT: ModernTokens = {
  bg: "#f6f9f8",
  "bg-alt": "#ecf1ef",
  card: "#ffffff",
  border: "#d2ddd9",
  text: "#1a2d29",
  "text-muted": "#3e564f",
  "text-dim": "#50655e",
  red: "#c3352b",
  orange: "#a95219",
  amber: "#8e630c",
  yellow: "#746c0e",
  green: "#337425",
  cyan: "#107771",
  blue: "#2a66b4",
  violet: "#694ebf",
  magenta: "#ae3977",
};

const NIGHT: ModernTokens = { ...LIGHT, bg: "#20252e", "bg-alt": "#252b35", text: "#e5e9f0" };

describe("Solarized", () => {
  test("both schemes define the same keys, every one six-digit hex", () => {
    expect(Object.keys(SOLARIZED.dark).sort()).toEqual(Object.keys(SOLARIZED.light).sort());
    for (const scheme of ["light", "dark"] as const)
      for (const [key, value] of Object.entries(SOLARIZED[scheme])) expect(`${key}=${value}`).toMatch(/=#[0-9a-f]{6}$/i);
  });

  test("the inset surface is bg mixed 40% into bgAlt", () => {
    const { bg, bgAlt, bgInset } = SOLARIZED.light;
    expect(mixHex(bg, 40, bgAlt)).toBe(bgInset);
  });
});

describe("mixHex", () => {
  test("mixes in srgb and rounds each channel", () => {
    expect(mixHex("#ffffff", 100, "#000000")).toBe("#ffffff");
    expect(mixHex("#ffffff", 0, "#000000")).toBe("#000000");
    expect(mixHex("#ffffff", 50, "#000000")).toBe("#808080");
    expect(mixHex("#102030", 25, "#405060")).toBe("#344454");
  });
});

describe("modernPalette", () => {
  test("carries the theme tokens and derives the mixed surfaces", () => {
    const p = modernPalette("light", LIGHT, NIGHT);
    expect(p.bg).toBe(LIGHT.bg!);
    expect(p.accent).toBe(LIGHT.cyan!);
    expect(p.accentAmber).toBe(LIGHT.amber!);
    expect(p.bgInset).toBe(mixHex(LIGHT.bg!, 40, LIGHT["bg-alt"]!));
    expect(p.cardHover).toBe(mixHex(LIGHT.text!, 3, LIGHT.card!));
    expect(p.textSecondary).toBe(mixHex(LIGHT.text!, 88, LIGHT.bg!));
    expect(p.assistantBubble).toBe(NIGHT["bg-alt"]!);
    expect(p.assistantBubbleText).toBe(NIGHT.text!);
    expect(p.activeBadgeText).toBe(LIGHT.card!);
    expect(modernPalette("dark", NIGHT, NIGHT).activeBadgeText).toBe(NIGHT.bg!);
  });

  test("has the Solarized keys, and falls back to a neutral for a missing token", () => {
    expect(Object.keys(modernPalette("light", LIGHT, NIGHT)).sort()).toEqual(Object.keys(SOLARIZED.light).sort());
    const empty = modernPalette("dark", undefined, undefined);
    for (const value of Object.values(empty)) expect(value).toMatch(HEX6);
    expect(empty.bg).toBe("#000000");
    expect(modernPalette("light", {}, {}).bg).toBe("#ffffff");
  });
});

describe("label hues", () => {
  test("every hue has a six-digit hex dot color", () => {
    expect(Object.keys(LABEL_HUE_HEX).sort()).toEqual([...LABEL_HUES].sort());
    for (const hue of LABEL_HUES) expect(LABEL_HUE_HEX[hue]).toMatch(HEX6);
  });

  test("the semantic labels and the hash slots use only known hues", () => {
    for (const hue of [...Object.values(SEMANTIC_LABEL_HUES), ...HASH_LABEL_HUES]) expect(LABEL_HUES).toContain(hue);
  });

  test("neighboring hash slots never repeat a hue", () => {
    for (let i = 0; i < HASH_LABEL_HUES.length; i++)
      expect(HASH_LABEL_HUES[i]).not.toBe(HASH_LABEL_HUES[(i + 1) % HASH_LABEL_HUES.length]);
    expect(new Set(HASH_LABEL_HUES).size).toBe(HASH_LABEL_HUES.length);
  });
});

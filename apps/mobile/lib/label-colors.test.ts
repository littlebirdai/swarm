import { describe, expect, test } from "bun:test";
import {
  HASH_LABEL_HUES,
  LABEL_HUE_HEX,
  SEMANTIC_LABEL_HUES,
} from "@platform/design/palettes";
import {
  DEFAULT_LABELS,
  peekLabelColor,
} from "@codecast/client-hooks/label-colors";
import { labelHexColor } from "./labelColors";

describe("labelHexColor", () => {
  test("a semantic label wears its canonical hue on the phone and on the web", () => {
    expect(DEFAULT_LABELS.sort()).toEqual(
      Object.keys(SEMANTIC_LABEL_HUES).sort(),
    );
    for (const [name, hue] of Object.entries(SEMANTIC_LABEL_HUES)) {
      expect(labelHexColor(name)).toBe(LABEL_HUE_HEX[hue]);
      expect(labelHexColor(name.toUpperCase())).toBe(LABEL_HUE_HEX[hue]);
      expect(peekLabelColor(name).dot).toStartWith(`bg-${hue}-`);
    }
  });

  test("the known semantic hexes stay the Tailwind dot shades", () => {
    expect(labelHexColor("bug")).toBe("#ef4444");
    expect(labelHexColor("feature")).toBe("#3b82f6");
    expect(labelHexColor("blocked")).toBe("#737373");
  });

  test("any other name gets the hex of the hue its web dot class names", () => {
    for (let i = 0; i < 200; i++) {
      const name = `label-${i}`;
      const color = peekLabelColor(name);
      expect(HASH_LABEL_HUES as readonly string[]).toContain(color.hue);
      expect(color.dot).toStartWith(`bg-${color.hue}-`);
    }
    for (const name of ["frontend", "api", "mobile"])
      expect(labelHexColor(name)).toMatch(/^#[0-9a-f]{6}$/);
  });
});

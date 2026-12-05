const FACE_HUES = [20, 55, 90, 130, 165, 200, 235, 270, 305, 340] as const;

export function faceHue(name: string): number {
  let hash = 5381;
  for (let i = 0; i < name.length; i++) {
    hash = (Math.imul(hash, 33) ^ name.charCodeAt(i)) >>> 0;
  }
  return FACE_HUES[hash % FACE_HUES.length]!;
}

export function faceInitial(name: string): string | null {
  for (const ch of name) {
    if (/[a-zA-Z0-9]/.test(ch)) return ch.toUpperCase();
  }
  return null;
}

export function firstNameOf(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "Someone";
  return trimmed.split(/\s+/)[0] ?? trimmed;
}

export function faceColors(name: string): {
  background: string;
  color: string;
} {
  const hue = faceHue(name);
  return {
    background: `oklch(var(--cs-face-l, 0.45) var(--cs-face-c, 0.06) ${hue})`,
    color: "var(--cs-face-ink, var(--sol-text))",
  };
}

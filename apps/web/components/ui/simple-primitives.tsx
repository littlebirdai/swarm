import { Bot, User } from "lucide-react";
import { faceColors, faceInitial } from "../../lib/simple-ui";

export function SimpleAvatar({
  name,
  size = 20,
  agent = false,
  presence = false,
  ringColor = "var(--sol-bg-alt)",
  className = "",
}: {
  name: string;
  size?: number;
  agent?: boolean;
  presence?: boolean;
  ringColor?: string;
  className?: string;
}) {
  const glyphSize = Math.round(size < 22 ? size * 0.62 : size * 0.5);
  const initial = agent ? null : faceInitial(name);
  const colors = initial ? faceColors(name) : undefined;
  const fontSize =
    size < 20
      ? "var(--fs-mark)"
      : size < 28
        ? "var(--fs-meta)"
        : "var(--fs-ui)";

  return (
    <span
      className={`relative inline-flex shrink-0 items-center justify-center rounded-full select-none ${className}`}
      style={{
        width: size,
        height: size,
        background: colors ? colors.background : "var(--cs-hover)",
        color: colors ? colors.color : "var(--sol-text-muted)",
        fontSize,
        fontWeight: 600,
        lineHeight: 1,
      }}
      aria-hidden
    >
      {agent ? (
        <Bot
          style={{ width: glyphSize, height: glyphSize }}
          strokeWidth={1.8}
        />
      ) : initial ? (
        initial
      ) : (
        <User
          style={{ width: glyphSize, height: glyphSize }}
          strokeWidth={1.8}
        />
      )}
      {presence && (
        <span
          className="absolute -bottom-[1.5px] -right-[1.5px] rounded-full"
          style={{
            width: 8,
            height: 8,
            background: "var(--cs-ok)",
            boxShadow: `0 0 0 1.5px ${ringColor}`,
          }}
        />
      )}
    </span>
  );
}

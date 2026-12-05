import type { ReactNode } from "react";
import { Bot, Check, User } from "lucide-react";
import { faceColors, faceInitial } from "../../lib/simple-ui";

export type SimpleSessionState = "working" | "waiting" | "done" | "idle";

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

export function SimpleStatusIcon({
  state,
  size = 14,
  className = "",
}: {
  state: SimpleSessionState;
  size?: number;
  className?: string;
}) {
  if (state === "working") {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center ${className}`}
        style={{ width: size, height: size }}
        aria-label="Working"
      >
        <svg
          width={size}
          height={size}
          viewBox="0 0 14 14"
          fill="none"
          aria-hidden
        >
          <circle
            cx="7"
            cy="7"
            r="5.5"
            stroke="var(--cs-ok)"
            strokeWidth="1.5"
          />
          <circle cx="7" cy="7" r="2.2" fill="var(--cs-ok)" />
        </svg>
      </span>
    );
  }
  if (state === "waiting") {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center ${className}`}
        style={{ width: size, height: size }}
        aria-label="Waiting"
      >
        <svg
          width={size}
          height={size}
          viewBox="0 0 14 14"
          fill="none"
          aria-hidden
        >
          <circle
            cx="7"
            cy="7"
            r="5.5"
            stroke="var(--cs-wait)"
            strokeWidth="1.5"
          />
        </svg>
      </span>
    );
  }
  if (state === "done") {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center rounded-full border ${className}`}
        style={{
          width: size,
          height: size,
          borderColor: "var(--sol-text-dim)",
          color: "var(--sol-text-dim)",
        }}
        aria-label="Done"
      >
        <Check
          style={{ width: size - 5, height: size - 5 }}
          strokeWidth={2.2}
        />
      </span>
    );
  }
  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center ${className}`}
      style={{ width: size, height: size }}
      aria-label="Idle"
    >
      <svg
        width={size}
        height={size}
        viewBox="0 0 14 14"
        fill="none"
        aria-hidden
      >
        <circle
          cx="7"
          cy="7"
          r="5.5"
          stroke="var(--sol-text-dim)"
          strokeWidth="1.25"
          strokeDasharray="2.2 2.2"
          opacity="0.7"
        />
      </svg>
    </span>
  );
}

export function SimpleSegmentedControl<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  className = "",
}: {
  value: T;
  options: ReadonlyArray<{ value: T; label: ReactNode; badge?: number }>;
  onChange: (next: T) => void;
  ariaLabel: string;
  className?: string;
}) {
  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={`inline-flex h-7 items-center rounded-[7px] p-[2px] ${className}`}
      style={{
        background: "var(--cs-hover)",
        border: "1px solid var(--cs-hairline)",
      }}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(opt.value)}
            className="inline-flex h-[22px] items-center gap-1.5 rounded-[5px] px-2.5 text-meta font-medium transition-colors"
            style={
              active
                ? {
                    background: "var(--cs-segment)",
                    color: "var(--sol-text)",
                    boxShadow: "0 1px 2px rgb(0 0 0 / 0.14)",
                  }
                : {
                    color: "var(--sol-text-muted)",
                  }
            }
          >
            <span>{opt.label}</span>
            {opt.badge != null && opt.badge > 0 && (
              <span className="tabular-nums text-sol-text-dim">
                {opt.badge}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

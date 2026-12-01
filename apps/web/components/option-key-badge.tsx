import { KeyCap } from "./KeyCap";

export function OptionKeyBadge({ n }: { n: number }) {
  if (n < 1 || n > 9) return null;
  return (
    <span data-option-key={n} aria-hidden className="inline-flex">
      <KeyCap size="xs">{String(n)}</KeyCap>
    </span>
  );
}

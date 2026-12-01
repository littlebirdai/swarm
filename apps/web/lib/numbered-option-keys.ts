import { hasOpenModal } from "@platform/keys";
import { OWNS_KEYS_SELECTOR } from "../shortcuts/keyOwnership";

export const OPTION_ARM_MS = 400;

export type CardKeyEvent = {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat?: boolean;
  target: EventTarget | null;
};

type TargetLike = {
  tagName?: string;
  isContentEditable?: boolean;
  closest?: (selector: string) => unknown;
};

const EDITABLE_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT"]);
const EDITABLE_HOST = '[contenteditable]:not([contenteditable="false"])';

export function isTypingTarget(target: EventTarget | null): boolean {
  const t = target as TargetLike | null;
  if (!t) return false;
  if (t.tagName && EDITABLE_TAGS.has(t.tagName)) return true;
  if (t.isContentEditable === true) return true;
  return !!t.closest?.(EDITABLE_HOST);
}

export function keysOwnedOutsideCard(
  target: EventTarget | null,
  card: Element | null | undefined,
): boolean {
  const owner = (target as TargetLike | null)?.closest?.(OWNS_KEYS_SELECTOR) as
    | Element
    | null
    | undefined;
  if (!owner) return false;
  if (!card) return true;
  return !owner.contains(card) && !card.contains(target as Node);
}

export function optionDigit(key: string): number | null {
  if (key.length !== 1 || key < "1" || key > "9") return null;
  return Number(key) - 1;
}

export function cardKeyContextAllowed(
  e: CardKeyEvent,
  card?: Element | null,
): boolean {
  if (e.repeat) return false;
  if (hasOpenModal(card ?? undefined)) return false;
  if (isTypingTarget(e.target)) return false;
  return !keysOwnedOutsideCard(e.target, card);
}

export function plainCardKeyAllowed(
  e: CardKeyEvent,
  card?: Element | null,
): boolean {
  if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return false;
  return cardKeyContextAllowed(e, card);
}

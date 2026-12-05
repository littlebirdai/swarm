import type { ReactNode } from "react";
import {
  SESSION_STATUS,
  type SessionStatus,
  type StatusMarkShape,
} from "../../lib/sessionStatus";

// The status vocabulary's visual half (lib/sessionStatus): the mark and the
// word every Modern surface draws for a session's state, so a card, a board
// tile, a /sessions row and a section header can never draw one differently.
// Marks are shapes as well as colours, and none of them moves: a list draws
// one per row, and one animating mark per row re-layers the page every frame.

const SHAPES: Record<StatusMarkShape, ReactNode> = {
  dot: (
    <>
      <circle
        cx="5"
        cy="5"
        r="3.85"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.2"
      />
      <circle cx="5" cy="5" r="1.65" fill="currentColor" />
    </>
  ),
  ask: (
    <circle
      cx="5"
      cy="5"
      r="3.85"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.35"
    />
  ),
  // Error: a filled warning triangle.
  alert: (
    <path
      d="M5 1.1 9.3 8.7H.7z"
      fill="currentColor"
      stroke="currentColor"
      strokeWidth=".6"
      strokeLinejoin="round"
    />
  ),
  // Starting: the working dot's ring, not yet closed.
  dashed: (
    <circle
      cx="5"
      cy="5"
      r="3.6"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeDasharray="2 1.55"
    />
  ),
  check: (
    <>
      <circle
        cx="5"
        cy="5"
        r="4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.1"
        opacity="0.7"
      />
      <path
        d="M3 5.2 4.4 6.6 7.2 3.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </>
  ),
  // Dormant: a crescent, parked until a wake.
  moon: (
    <path
      d="M6.6 1.3A3.9 3.9 0 1 0 8.9 6.6 3.1 3.1 0 0 1 6.6 1.3z"
      fill="currentColor"
    />
  ),
  ring: (
    <circle
      cx="5"
      cy="5"
      r="3.6"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeDasharray="2 1.8"
      opacity="0.7"
    />
  ),
  // Stashed: into the tray.
  aside: (
    <path
      d="M5 1.2v4.6M3.1 3.9 5 5.8l1.9-1.9M1.4 6.4v2.3h7.2V6.4"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  ),
  // Killed: a cross.
  cross: (
    <path
      d="m2.5 2.5 5 5m0-5-5 5"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
    />
  ),
};

/** A state's mark, in its colour. */
export function SessionStatusMark({
  status,
  size = 10,
  className = "",
}: {
  status: SessionStatus;
  size?: number;
  className?: string;
}) {
  const meta = SESSION_STATUS[status];
  return (
    <svg
      data-status-mark={status}
      viewBox="0 0 10 10"
      width={size}
      height={size}
      aria-hidden
      className={`shrink-0 ${meta.text} ${className}`}
    >
      {SHAPES[meta.mark]}
    </svg>
  );
}

/** A state's word, in its colour. The tooltip says what the word means, or
 *  the reason behind it when the caller has one. */
export function SessionStatusWord({
  status,
  title,
  className = "",
}: {
  status: SessionStatus;
  title?: string;
  className?: string;
}) {
  const meta = SESSION_STATUS[status];
  return (
    <span
      data-status-word={status}
      title={title ?? meta.meaning}
      className={`${meta.text} ${className}`}
    >
      {meta.word}
    </span>
  );
}

/** Mark then word: a state named on its own (a /sessions row, a board count). */
export function SessionStatusLabel({
  status,
  title,
  className = "",
}: {
  status: SessionStatus;
  title?: string;
  className?: string;
}) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 whitespace-nowrap ${className}`}
    >
      <SessionStatusMark status={status} />
      <SessionStatusWord
        status={status}
        title={title}
        className="font-medium"
      />
    </span>
  );
}

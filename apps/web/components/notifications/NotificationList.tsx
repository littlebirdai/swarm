"use client";

// The notification dropdown's panel: header with the unread count, the list
// (waiting bursts folded into one group row), and "View all". Props only; the
// bell feeds it from the store and owns the verbs.

import { useMemo, type MouseEvent } from "react";
import { NotificationRow } from "./NotificationRow";

export function NotificationList({
  notifications,
  unreadCount,
  onOpen,
  onContextMenu,
  onViewAll,
  floating = true,
  className,
}: {
  notifications: any[];
  unreadCount: number;
  onOpen: (n: any) => void;
  onContextMenu?: (e: MouseEvent, n: any) => void;
  onViewAll: () => void;
  floating?: boolean;
  className?: string;
}) {
  const entries = useMemo(() => notifications.slice(0, 20), [notifications]);

  return (
    <div
      className={`${floating ? "cc-topbar-menu absolute right-0 mt-2 w-[calc(100vw-1rem)] sm:w-[520px] max-w-[520px] " : ""}bg-sol-bg border border-sol-border rounded-lg shadow-lg overflow-hidden${floating ? " z-50" : ""}${className ? ` ${className}` : ""}`}
    >
      <div className="px-5 py-3 border-b border-sol-border flex items-center justify-between">
        <h3 className="text-sm font-semibold text-sol-text">Notifications</h3>
        {unreadCount !== undefined && unreadCount > 0 && (
          <span className="text-xs text-sol-text-muted">
            {unreadCount} unread
          </span>
        )}
      </div>

      <div
        className={`${floating ? "max-h-[min(600px,calc(100dvh-170px))]" : "max-h-[600px]"} overflow-y-auto`}
      >
        {entries.length === 0 ? (
          <div className="px-5 py-12 text-center text-sol-text-muted">
            No notifications yet
          </div>
        ) : (
          entries.map((n: any) => (
            <NotificationRow
              key={String(n._id)}
              notification={n}
              onOpen={onOpen}
              onContextMenu={onContextMenu}
            />
          ))
        )}
      </div>

      {entries.length > 0 && (
        <div className="px-5 py-3 border-t border-sol-border">
          <button
            onClick={onViewAll}
            className="text-sm transition-colors w-full text-center text-sol-yellow hover:text-sol-yellow-bright"
          >
            View all
          </button>
        </div>
      )}
    </div>
  );
}

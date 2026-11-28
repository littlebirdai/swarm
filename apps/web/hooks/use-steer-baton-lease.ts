import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { useConvex } from "convex/react";
import { msUntilInputQuiet } from "../lib/inputQuiet";
import { useInboxStore } from "../store/inboxStore";
import { useWatchEffect } from "./useWatchEffect";

export const BATON_RENEW_EVERY_MS = 10_000;
export const BATON_ACTIVE_WITHIN_MS = 60_000;

type LeaseClient = {
  mutation(reference: unknown, args: unknown): Promise<unknown>;
};

function heldToken(
  state: { fencedSteerClaims: Record<string, any> },
  scope: string | undefined,
  viewerId: string | undefined,
): number | null {
  const row = scope ? state.fencedSteerClaims[scope] : undefined;
  if (!row || !viewerId || row.viewer !== viewerId) return null;
  if (row.holder?.id !== viewerId) return null;
  return typeof row.baton_token === "number" ? row.baton_token : null;
}

function windowIsActive(): boolean {
  if (typeof document === "undefined") return true;
  return document.visibilityState === "visible" && document.hasFocus();
}

function online(): boolean {
  return typeof navigator === "undefined" || navigator.onLine !== false;
}

function lockManager(): LockManager | undefined {
  return typeof navigator === "undefined" ? undefined : navigator.locks;
}

function holdSharedLock(
  locks: LockManager,
  name: string,
): () => Promise<unknown> {
  const abort = new AbortController();
  let letGo = () => {};
  const held = locks
    .request(
      name,
      { mode: "shared", signal: abort.signal },
      () => new Promise<void>((resolve) => (letGo = resolve)),
    )
    .catch(() => {});
  return () => {
    abort.abort();
    letGo();
    return held;
  };
}

export function holdSteerBaton(
  convex: LeaseClient,
  conversationId: string,
  token: number,
): () => void {
  const args = {
    conversation_id: conversationId as Id<"conversations">,
    token,
  };
  const locks = lockManager();
  const lockName = `steer-baton:${conversationId}:${token}`;
  const letGoOfLock = locks ? holdSharedLock(locks, lockName) : undefined;
  let stopped = false;
  const sendRelease = () => {
    if (!online()) return;
    void convex.mutation(api.steerBaton.release, args).catch(() => {});
  };
  const stop = (): Promise<unknown> | null => {
    if (stopped) return null;
    stopped = true;
    clearInterval(timer);
    if (typeof window !== "undefined")
      window.removeEventListener("pagehide", release);
    return letGoOfLock ? letGoOfLock() : Promise.resolve();
  };
  const release = () => {
    const stopping = stop();
    if (!stopping) return;
    if (!locks) return sendRelease();
    void stopping
      .then(() =>
        locks.request(
          lockName,
          { mode: "exclusive", ifAvailable: true },
          (lock) => {
            if (lock) sendRelease();
          },
        ),
      )
      .catch(() => {});
  };
  const renew = () => {
    if (stopped || !online() || !windowIsActive()) return;
    if (msUntilInputQuiet(BATON_ACTIVE_WITHIN_MS) === 0) return;
    void convex
      .mutation(api.steerBaton.renew, args)
      .then((result) => {
        if ((result as { status?: string } | null)?.status !== "held")
          void stop();
      })
      .catch(() => {});
  };
  const timer = setInterval(renew, BATON_RENEW_EVERY_MS);
  if (typeof window !== "undefined")
    window.addEventListener("pagehide", release);
  return release;
}

export function useSteerBatonLease(
  scope: string | undefined,
  viewerId: string | undefined,
): void {
  const token = useInboxStore((state) => heldToken(state, scope, viewerId));
  const convex = useConvex();
  useWatchEffect(() => {
    if (!scope || token === null) return;
    return holdSteerBaton(convex, scope, token);
  }, [convex, scope, token]);
}

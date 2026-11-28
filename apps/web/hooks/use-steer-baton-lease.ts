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

export function holdSteerBaton(
  convex: LeaseClient,
  conversationId: string,
  token: number,
): () => void {
  const args = {
    conversation_id: conversationId as Id<"conversations">,
    token,
  };
  let stopped = false;
  const online = () =>
    typeof navigator === "undefined" || navigator.onLine !== false;
  const stop = () => {
    if (stopped) return false;
    stopped = true;
    clearInterval(timer);
    if (typeof window !== "undefined")
      window.removeEventListener("pagehide", release);
    return true;
  };
  const release = () => {
    if (!stop() || !online()) return;
    void convex.mutation(api.steerBaton.release, args).catch(() => {});
  };
  const renew = () => {
    if (stopped || !online()) return;
    if (msUntilInputQuiet(BATON_ACTIVE_WITHIN_MS) === 0) return;
    void convex
      .mutation(api.steerBaton.renew, args)
      .then((result) => {
        if ((result as { status?: string } | null)?.status !== "held") stop();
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

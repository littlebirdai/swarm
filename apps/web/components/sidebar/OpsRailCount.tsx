"use client";

import { memo, useMemo } from "react";
import { useOpsAttention } from "../ops/useOpsAttention";
import { useSourceHealthMap } from "../ops/useSourceHealth";
import { opsBadge } from "../ops/opsHomeModel";
import { NavCount } from "./navPrimitives";
import { useInboxStore } from "../../store/inboxStore";
import { useWatchEffect } from "../../hooks/useWatchEffect";

export const OpsRailBadgeFeeder = memo(function OpsRailBadgeFeeder() {
  const items = useOpsAttention(useSourceHealthMap());
  const { n, words } = useMemo(() => opsBadge(items), [items]);
  useWatchEffect(() => {
    useInboxStore.getState().setOpsRailBadge({ n, words });
  }, [n, words]);
  return null;
});

export const OpsRailCount = memo(function OpsRailCount() {
  const n = useInboxStore((s) => s.opsRailBadge?.n ?? 0);
  const words = useInboxStore((s) => s.opsRailBadge?.words ?? "");
  if (!n) return null;
  return (
    <span title={words}>
      <NavCount n={n} tone="bg-sol-red text-white" kind="alert" />
    </span>
  );
});

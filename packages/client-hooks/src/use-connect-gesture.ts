import { useState } from "react";
import { describeConnectorError } from "@codecast/client-models/connector-return";
import { useClientRuntime } from "./runtime";

export function useConnectGesture() {
  const { openConnectUrl } = useClientRuntime();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const attempt = async (fn: () => Promise<void>, fallback: string) => {
    setError(null);
    setBusy(true);
    try {
      await fn();
    } catch (e: any) {
      setError(e?.message ?? fallback);
    } finally {
      setBusy(false);
    }
  };

  const settle = (
    res: { ok?: boolean; error?: string } | null | undefined,
    fallback: string,
  ) => {
    if (res?.ok) return true;
    setError(res?.error ?? fallback);
    return false;
  };

  const openMinted = async (
    mint: () => Promise<{ ok?: boolean; url?: string; error?: string } | null>,
    fallback: string,
    { sameTab = false }: { sameTab?: boolean } = {},
  ) => {
    const res = await mint();
    if (settle(res && { ...res, ok: !!(res.ok && res.url) }, fallback))
      openConnectUrl(res!.url!, sameTab);
  };

  return {
    busy,
    error: error && describeConnectorError(error),
    setError,
    attempt,
    settle,
    openMinted,
  };
}

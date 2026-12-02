import { argumentValidationProblem } from "@codecast/convex-errors/convexErrors";
import {
  fitsTranscriptUplink,
  type TranscriptAppendResult,
  type TranscriptAppendWrite,
} from "@codecast/edge-contract";
import type {
  SyncTranscriptUplink,
  TranscriptDeadlineHooks,
  TranscriptUplinkClientLike,
  TranscriptUplinkHandle,
  TranscriptUplinkRoute,
  TranscriptUplinkStartOptions,
  TranscriptUplinkSyncTarget,
} from "./types";

export type {
  SyncTranscriptUplink,
  TranscriptDeadlineHooks,
  TranscriptSubmission,
  TranscriptUplinkClientLike,
  TranscriptUplinkHandle,
  TranscriptUplinkOpener,
  TranscriptUplinkRoute,
  TranscriptUplinkStartOptions,
  TranscriptUplinkSyncTarget,
} from "./types";
export type {
  TranscriptAppendResult,
  TranscriptAppendWrite,
} from "@codecast/edge-contract";

export function isStartupReadFailure(
  error: unknown,
): error is Error & { startupReadFailure: true; spoolPath?: string } {
  return (
    error instanceof Error &&
    (error as { startupReadFailure?: boolean }).startupReadFailure === true
  );
}

export function attachTranscriptUplink(
  sync: Pick<TranscriptUplinkSyncTarget, "setTranscriptUplink">,
  opening: Promise<TranscriptUplinkClientLike>,
  report: (error: Error) => void,
  route: Promise<TranscriptUplinkRoute>,
): TranscriptUplinkHandle {
  let detached = false;
  const started = opening
    .then(async (uplink) => {
      await uplink.start();
      return true;
    })
    .catch((error: unknown) => {
      if (!isStartupReadFailure(error)) {
        report(error instanceof Error ? error : new Error(String(error)));
        return false;
      }
      detached = true;
      sync.setTranscriptUplink(undefined, binding);
      const spoolPath = error.spoolPath;
      report(
        new Error(
          `${error.message}. Transcript writes fell back to legacy${spoolPath ? `. Spool left for inspection at ${spoolPath}` : ""}`,
          { cause: error.cause },
        ),
      );
      void opening.then((uplink) => uplink.close()).catch(() => {});
      void route.then((open) => open.close()).catch(() => {});
      return false;
    });
  route.catch((error: unknown) =>
    report(error instanceof Error ? error : new Error(String(error))),
  );
  const run = async <T>(
    call: (uplink: SyncTranscriptUplink) => Promise<T>,
    legacy: T,
  ) => {
    try {
      return await call(await route);
    } catch (error) {
      if (
        detached ||
        (isStartupReadFailure(error) && !(await started) && detached)
      )
        return legacy;
      throw error;
    }
  };
  const binding: SyncTranscriptUplink = {
    submit: (write) =>
      run((uplink) => uplink.submit(write), { status: "legacy" }),
    waitForReplay: (id) => run((uplink) => uplink.waitForReplay(id), undefined),
  };
  sync.setTranscriptUplink(binding);
  let closing: Promise<void> | undefined;
  return {
    opening,
    close: () =>
      (closing ??= (async () => {
        await opening.then((uplink) => uplink.close()).catch(() => {});
        await route.then((open) => open.close()).catch(() => {});
      })()),
  };
}

export function startTranscriptUplink(
  sync: TranscriptUplinkSyncTarget,
  options: TranscriptUplinkStartOptions,
): TranscriptUplinkHandle | undefined {
  const { convexUrl, account, readConfig, logError, openUplink, openRoute } =
    options;
  if (!account) return undefined;
  const opening = Promise.resolve().then(() =>
    openUplink(sync, {
      convexUrl,
      account,
      bearer: () => {
        const latest = readConfig();
        if (
          latest?.user_id !== account ||
          (latest?.convex_url || process.env.CONVEX_URL) !== convexUrl
        )
          return null;
        if (latest?.auth_token) sync.setApiToken(latest.auth_token);
        return latest?.auth_token ?? null;
      },
    }),
  );
  return attachTranscriptUplink(
    sync,
    opening,
    (error) => logError("Transcript uplink startup failed", error),
    openRoute(opening),
  );
}

export function withoutDeliveryIds<T extends { delivery_ids?: unknown }>(
  message: T,
): Omit<T, "delivery_ids"> {
  const { delivery_ids: _ids, ...rest } = message;
  return rest;
}

export async function tryTranscriptUplink(
  uplink: SyncTranscriptUplink | undefined,
  conversationId: string,
  batch: Array<{ message_uuid?: string; delivery_ids?: unknown }>,
  echoes: boolean,
  deadline?: TranscriptDeadlineHooks,
) {
  if (!uplink || !batch.every((message) => message.message_uuid)) return;
  const write = {
    conversation_id: conversationId,
    messages: JSON.parse(
      JSON.stringify(echoes ? batch : batch.map(withoutDeliveryIds)),
    ),
    ...(echoes ? { echo_ids: true } : {}),
  };
  if (!fitsTranscriptUplink(write)) return;

  (deadline?.check ?? deadline?.checkTranscriptDeadline)?.();
  const result = await uplink.submit(write);
  if (result.status === "refused")
    throw new Error("Transcript write refused for this conversation");
  if (result.status === "applied") return result;
}

export async function replayTranscriptWrite(
  write: TranscriptAppendWrite,
  mutate: (
    payload: TranscriptAppendWrite,
  ) => Promise<{ inserted: number; ids: string[] }>,
  deadline?: TranscriptDeadlineHooks,
): Promise<TranscriptAppendResult> {
  const run =
    deadline?.outside ??
    deadline?.outsideTranscriptDeadline ??
    ((fn: () => Promise<unknown>) => fn());
  const send = (payload: TranscriptAppendWrite) =>
    run(() => mutate(payload)) as Promise<{ inserted: number; ids: string[] }>;
  try {
    let result: { inserted: number; ids: string[] };
    try {
      result = await send(write);
    } catch (error) {
      if (
        !write.echo_ids ||
        !/echo_ids|delivery_ids/.test(argumentValidationProblem(error) ?? "")
      )
        throw error;
      result = await send({
        conversation_id: write.conversation_id,
        messages: write.messages.map(withoutDeliveryIds),
      });
    }
    return { status: "applied", ...result };
  } catch (error) {
    if (
      argumentValidationProblem(error) ||
      /Conversation not found|can only add messages to your own conversations|hosted conversation's transcript/.test(
        error instanceof Error ? error.message : "",
      )
    )
      return { status: "refused" };
    throw error;
  }
}

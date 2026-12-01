import {
  makeFunctionReference,
  type FunctionArgs,
  type FunctionReturnType,
} from "convex/server";
import type { api } from "../../../server/convex/_generated/api";
import type { SyncService } from "../syncService";

export const approvalLookupFailure =
  "Swarm could not check the approval policy, so this was not run.";

type SettledArgs = FunctionArgs<typeof api.approvalDecisions.settledForRuns>;
type SettledResult = FunctionReturnType<
  typeof api.approvalDecisions.settledForRuns
>;

const settledForRuns = makeFunctionReference<
  "query",
  SettledArgs,
  SettledResult
>("approvalDecisions:settledForRuns");

function observeAnswer(
  sync: SyncService,
  input: SettledArgs,
  cardId: string,
  signal: AbortSignal,
): Promise<SettledResult[number]["answer"]> {
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let active = true;
    let unwatch = () => {};
    let unlisten = () => {};
    let connectionCount = 0;
    const finish = (answer: SettledResult[number]["answer"]) => {
      if (!active) return;
      active = false;
      signal.removeEventListener("abort", abort);
      unwatch();
      unlisten();
      resolve(answer);
    };
    const abort = () => finish(undefined);
    const unavailable = {
      type: "deny",
      message: approvalLookupFailure,
    } as const;
    const receive = (rows: SettledResult, authoritative: boolean) => {
      if (!active) return;
      const card = rows.find((row) => row._id === cardId);
      if (!card) {
        if (authoritative) finish(unavailable);
      } else if (card.status !== "pending") {
        finish(card.answer ?? { type: "cancel" });
      }
    };
    const catchUp = () => {
      void sync
        .getClient()
        .query(settledForRuns, input)
        .then(
          (rows) => receive(rows, true),
          () => {},
        );
    };
    try {
      const client = sync.getSubscriptionClient();
      signal.addEventListener("abort", abort, { once: true });
      unwatch = client.onUpdate(
        settledForRuns,
        input,
        (rows) => receive(rows, false),
        catchUp,
      );
      unlisten = client.subscribeToConnectionState((state) => {
        if (
          !active ||
          !state.isWebSocketConnected ||
          state.connectionCount === connectionCount
        )
          return;
        connectionCount = state.connectionCount;
        catchUp();
      });
    } catch {
      finish(unavailable);
    }
    if (signal.aborted) abort();
    if (active) catchUp();
    else {
      unwatch();
      unlisten();
    }
  });
}

type CancelArgs = FunctionArgs<typeof api.permissions.cancelPermissionRequest>;
const cancelCard = makeFunctionReference<"mutation", CancelArgs, boolean>(
  "permissions:cancelPermissionRequest",
);

export async function waitForUnfencedAnswer(
  sync: SyncService,
  input: SettledArgs,
  cardId: string,
  signal: AbortSignal,
) {
  const answer = await observeAnswer(sync, input, cardId, signal);
  if (!answer && signal.aborted && signal.reason?.name !== "TimeoutError") {
    await sync
      .getClient()
      .mutation(
        cancelCard,
        {
          api_token: input.api_token,
          permission_id: cardId as CancelArgs["permission_id"],
        },
        { skipQueue: true },
      )
      .catch(() => {});
  }
  return answer;
}

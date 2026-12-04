import {
  ScopeCommitFailure,
  type ScopeCommitResult,
} from "@codecast/client-store/scope-commit";
import { api } from "@codecast/convex/convex/_generated/api";
import type { FunctionReturnType } from "convex/server";
import type { createScopeLogFreshness } from "@codecast/client-store/scope-log-freshness";
import {
  readSnapshotPage,
  scopeRowKey,
  type HeldScopeRows,
  type ScopeRowChange,
  type ScopeSeen,
  type ScopeSeenAction,
} from "@codecast/client-store/scope-replay-rows";
import type {
  ScopeEntry,
  ScopeEvent,
  ScopeRequest,
} from "@codecast/client-store/scope-sync-state";
import {
  inboxSnapshotCoverage,
  withInboxReplayLane,
  retireInboxSnapshot,
  withReplayTimeout,
} from "@codecast/client-models/inbox-replay-lane";
import {
  resolveScopeComposition,
  ScopeConflicted,
  ScopeUnauthenticated,
} from "./scope-replay-composition";
import { queryReplay } from "./sync-feed-rows";
import type { InlineScopeRange } from "@codecast/client-models/sync-heads";

type SnapshotReply = FunctionReturnType<typeof api.syncLog.scopeSnapshot>;
type SettleReply = FunctionReturnType<typeof api.syncLog.scopeSettle>;
type FinalSettle = Extract<SettleReply, { status: "ok"; last: true }>;
type AuthorizedRange = Extract<
  FunctionReturnType<typeof api.syncLog.getRange>,
  { actions: unknown }
>;

type ReplayCommit = {
  scope: string;
  attempt: string;
  rows: ScopeRowChange[];
  cursor?: number;
  event: ScopeEvent;
  mode: "page" | "delta" | "settle";
  current: () => boolean;
};

type ScopeReplayPorts = {
  current?(): boolean;
  applied?(direct: number, refetch: number): void;
  entry(scope: string): ScopeEntry | undefined;
  cursor(scope: string): number | null;
  transition(scope: string, event: ScopeEvent): void;
  nextAttempt(): string;
  held(): HeldScopeRows;
  subscribed(): ReadonlySet<string>;
  viewer(): string;
  authReady(): boolean;
  commit(input: ReplayCommit): Promise<Pick<ScopeCommitResult, "rows">>;
  revoke(scope: string): Promise<void>;
  disowned?(ids: string[]): void;
  lifecycle(
    events: readonly { entity: string; id: string; event: string }[],
    scope?: string,
  ): Promise<void>;
  freshness: ReturnType<typeof createScopeLogFreshness>;
};

type AttemptRows = { id: string; seen: ScopeSeen; settle: ScopeSeenAction[] };

type Request = NonNullable<ScopeEntry["request"]>;
type ReplayStep = (signal: AbortSignal) => Promise<void>;

export function createScopeReplay(
  convex: unknown,
  ports: ScopeReplayPorts,
  signal: AbortSignal,
) {
  const running = new Map<
    string,
    { attempt: string; controller: AbortController; done: Promise<void> }
  >();
  const buffered = new Map<
    string,
    { attempt: string; request: Request; step: ReplayStep }
  >();
  const pages = new Map<string, AttemptRows>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const offered = new Map<
    string,
    { range: InlineScopeRange; startSeq: number }
  >();

  function attemptRows(scope: string, id: string): AttemptRows {
    const existing = pages.get(scope);
    if (existing?.id === id) return existing;
    const fresh: AttemptRows = { id, seen: new Map(), settle: [] };
    pages.set(scope, fresh);
    return fresh;
  }

  function current(
    scope: string,
    attempt: string,
    request: Request,
    active: AbortSignal,
  ): boolean {
    const entry = ports.entry(scope);
    return (
      !active.aborted &&
      ports.current?.() !== false &&
      entry?.attempt === attempt &&
      entry.request === request &&
      !entry.tombstoned
    );
  }

  function schedule(scope: string, at: number) {
    clearTimeout(timers.get(scope));
    timers.set(
      scope,
      setTimeout(
        () => {
          timers.delete(scope);
          wake(scope);
        },
        Math.max(0, at - Date.now()),
      ),
    );
  }

  async function assemble(
    scope: string,
    entry: ScopeEntry,
    request: ScopeRequest,
    result: {
      rows: ScopeSeenAction[];
      position: number;
      hasMore: boolean;
      settle?: AttemptRows;
      lifecycle: Array<{ entity: string; id: string; event: string }>;
    },
    active: AbortSignal,
  ) {
    const attempt = entry.attempt!;
    const disowned = new Set(
      result.lifecycle.flatMap(({ entity, id, event }) =>
        entity === "session_owner" &&
        event === "scope_removed" &&
        id.startsWith("session-owner:")
          ? [id.slice("session-owner:".length)]
          : [],
      ),
    );
    const snapshot = inboxSnapshotCoverage(convex as object, scope);
    const actions = result.rows.flatMap(({ action, requestStartSeq }) => {
      if (
        action.entity_type === "conversations" &&
        disowned.has(action.entity_id)
      )
        return [];
      if (
        action.entity_type !== "conversations" ||
        !snapshot ||
        (action.position ?? Infinity) > snapshot.position ||
        !snapshot.ids.has(action.entity_id)
      )
        return [{ action, requestStartSeq }];
      return action.op === "upsert"
        ? [{ action: { ...action, patch: undefined }, requestStartSeq }]
        : [];
    });
    const {
      rows,
      current: fresh,
      direct,
      refetch,
    } = await resolveScopeComposition(
      convex,
      {
        scope,
        attempt,
        viewer: ports.viewer(),
        subscribed: ports.subscribed(),
        held: ports.held(),
        seen: result.settle?.seen,
        windowFloor: entry.windowFloor,
        actions,
        freshness: ports.freshness,
      },
      active,
    );
    const stillCurrent = () => current(scope, attempt, request, active);
    if (!stillCurrent()) return;
    if (!fresh()) throw new ScopeConflicted();
    const committed = await ports.commit({
      scope,
      attempt,
      rows,
      cursor: result.position,
      mode: result.settle ? "settle" : "delta",
      event: {
        type: "COMMITTED",
        attempt,
        position: result.position,
        hasMore: result.hasMore,
      },
      current: () => stillCurrent() && fresh(),
    });
    if (!active.aborted) {
      const removed = committed.rows.flatMap(({ collection, id, row }) =>
        collection === "sessions" && row === null && disowned.has(id)
          ? [id]
          : [],
      );
      if (removed.length) ports.disowned?.(removed);
      if (!result.settle) ports.applied?.(direct, refetch);
      retireInboxSnapshot(convex as object, scope, result.position);
      await ports.lifecycle(result.lifecycle, scope);
    }
    if (result.settle) pages.delete(scope);
  }

  function withLifecycle(actions: ScopeSeenAction[]) {
    return actions.flatMap(({ action }) =>
      ["scope", "member", "session_owner"].includes(action.entity_type)
        ? [
            {
              entity: action.entity_type,
              id: action.entity_id,
              event: action.op,
            },
          ]
        : [],
    );
  }

  function settleStep(
    scope: string,
    entry: ScopeEntry,
    request: Request,
    reply: FinalSettle,
    requestStartSeq: number,
  ): ReplayStep {
    const seen = attemptRows(scope, entry.attempt!);
    const pending = reply.pending.map((action) => ({
      action,
      requestStartSeq,
    }));
    const lifecycle = reply.lifecycle.flatMap((slot) =>
      slot.events.map((op) => ({
        entity: slot.entity_type,
        id: slot.entity_id,
        event: op,
      })),
    );
    const actions = [
      ...seen.settle,
      ...reply.actions.map((action) => ({ action, requestStartSeq })),
    ];
    actions.push(...pending);
    for (const { entity, id, event } of lifecycle) {
      if (entity === "session_owner" && event === "scope_removed")
        actions.push({
          action: { entity_type: entity, entity_id: id, op: event },
          requestStartSeq,
        });
    }
    const events = new Map(
      [...withLifecycle(actions), ...lifecycle].map((event) => [
        JSON.stringify([event.entity, event.id, event.event]),
        event,
      ]),
    );
    return (active) =>
      assemble(
        scope,
        entry,
        request,
        {
          rows: actions,
          position: reply.head,
          hasMore: false,
          settle: seen,
          lifecycle: [...events.values()],
        },
        active,
      );
  }

  function bufferedStep(
    scope: string,
    attempt: string,
    request: Request,
    step: ReplayStep,
  ) {
    buffered.set(scope, { attempt, request, step });
    return step;
  }

  async function send(
    scope: string,
    entry: ScopeEntry,
    request: Request,
    active: AbortSignal,
  ): Promise<void> {
    const attempt = entry.attempt!;
    const parked = buffered.get(scope);
    if (parked?.request === request && parked.attempt === attempt) {
      await parked.step(active);
      return;
    }
    buffered.delete(scope);
    const identity = { scope_key: scope, attempt, v: entry.v };
    const inline = offered.get(scope);
    offered.delete(scope);
    const useInline =
      request.kind === "range" && inline?.range.from === request.from;
    const requestStartSeq = useInline
      ? inline.startSeq
      : ports.freshness.sequence();
    if (request.kind === "range") {
      const reply: AuthorizedRange | { status: "unauthenticated" } = useInline
        ? {
            actions: inline.range.actions,
            nextFrom: inline.range.nextFrom,
            hasMore: false,
          }
        : ((await queryReplay(
            convex,
            api.syncLog.getRange,
            {
              scope_key: scope,
              from: request.from,
              limit: 500,
              cargo: true,
            },
            active,
          )) as AuthorizedRange | { status: "unauthenticated" });
      if (!current(scope, attempt, request, active)) return;
      if ("status" in reply && reply.status === "unauthenticated")
        throw new ScopeUnauthenticated();
      if (!("actions" in reply)) throw new Error("Invalid range reply");
      if ("authorized" in reply && reply.authorized === false)
        return ports.revoke(scope);
      if ("resync" in reply && reply.resync) {
        ports.transition(scope, {
          type: "RESTART",
          attempt,
          nextAttempt: ports.nextAttempt(),
          v: entry.v,
        });
        return;
      }
      if (ports.cursor(scope) !== request.from) return;
      const latest = ports.entry(scope)!.latestHead;
      if (
        reply.nextFrom < request.from ||
        (reply.nextFrom === request.from &&
          (latest > request.from || reply.hasMore))
      )
        throw new Error("Scope range did not advance");
      ports.transition(scope, { type: "REPLY_OK", attempt });
      const actions = reply.actions.map((action) => ({
        action,
        requestStartSeq,
      }));
      await bufferedStep(scope, attempt, request, (nextSignal) =>
        assemble(
          scope,
          entry,
          request,
          {
            rows: actions,
            position: reply.nextFrom,
            hasMore: reply.hasMore,
            lifecycle: withLifecycle(actions),
          },
          nextSignal,
        ),
      )(active);
      return;
    }

    const reply =
      request.kind === "page"
        ? ((await queryReplay(
            convex,
            api.syncLog.scopeSnapshot,
            { ...identity, after: request.after },
            active,
          )) as SnapshotReply)
        : ((await queryReplay(
            convex,
            api.syncLog.scopeSettle,
            { ...identity, anchor: request.anchor, from: request.from },
            active,
          )) as SettleReply);
    if (!current(scope, attempt, request, active) || reply.attempt !== attempt)
      return;
    if (reply.status === "unauthenticated") throw new ScopeUnauthenticated();
    if (reply.status === "revoked") return ports.revoke(scope);
    if (reply.status === "restart" || reply.status === "resync") {
      ports.transition(scope, {
        type: "RESTART",
        attempt,
        nextAttempt: ports.nextAttempt(),
        v: reply.status === "restart" ? reply.v : entry.v,
      });
      return;
    }
    if (reply.status !== "ok")
      throw new Error("Scope snapshot or settle unavailable");
    if (reply.v !== entry.v) {
      ports.transition(scope, {
        type: "RESTART",
        attempt,
        nextAttempt: ports.nextAttempt(),
        v: reply.v,
      });
      return;
    }
    if ("pages" in reply) {
      const anchor = reply.snapshotPosition ?? entry.anchor;
      if (anchor === null || (!reply.done && !reply.next))
        throw new Error("Invalid scope snapshot page");
      if (
        request.kind === "page" &&
        request.after &&
        reply.next &&
        JSON.stringify(request.after) === JSON.stringify(reply.next)
      )
        throw new Error("Scope snapshot did not advance");
      ports.transition(scope, { type: "REPLY_OK", attempt });
      const seen = attemptRows(scope, attempt).seen;
      const additions: ScopeSeen = new Map();
      const rows: ScopeRowChange[] = [];
      for (const change of readSnapshotPage(reply.pages)) {
        const key = scopeRowKey(change);
        if (seen.has(key) || additions.has(key)) continue;
        additions.set(key, { change, requestStartSeq });
        if (
          !change.row?.partial &&
          !ports.freshness.newer(key, requestStartSeq, attempt)
        )
          rows.push(change);
      }
      await ports.commit({
        scope,
        attempt,
        mode: "page",
        rows,
        event: {
          type: "PAGE",
          attempt,
          anchor,
          windowFloor: reply.windowFloor,
          next: reply.next,
        },
        current: () =>
          current(scope, attempt, request, active) &&
          rows.every(
            (row) =>
              !ports.freshness.newer(
                scopeRowKey(row),
                requestStartSeq,
                attempt,
              ),
          ),
      });
      for (const [key, value] of additions) seen.set(key, value);
      return;
    }
    if (!reply.last) {
      const seen = attemptRows(scope, attempt);
      if (request.kind !== "settle" || reply.nextFrom <= request.from)
        throw new Error("Scope settle did not advance");
      seen.settle.push(
        ...reply.actions.map((action) => ({ action, requestStartSeq })),
      );
      ports.transition(scope, {
        type: "SETTLE_MORE",
        attempt,
        nextFrom: reply.nextFrom,
      });
      return;
    }
    ports.transition(scope, { type: "REPLY_OK", attempt });
    await bufferedStep(
      scope,
      attempt,
      request,
      settleStep(scope, entry, request, reply, requestStartSeq),
    )(active);
  }

  function wake(scope: string, edge = false) {
    if (signal.aborted || ports.current?.() === false) return;
    let entry = ports.entry(scope);
    const now = Date.now();
    if (entry?.state === "breaker" || edge) {
      ports.transition(scope, {
        type: "COOLDOWN_ELAPSED",
        cursor: ports.cursor(scope),
        attempt: ports.nextAttempt(),
        now,
        edge,
      });
      entry = ports.entry(scope);
      if (entry?.state === "breaker") {
        schedule(scope, entry.retryAt);
        return;
      }
    }
    if (ports.authReady() && (entry?.authWait || edge)) {
      ports.transition(scope, { type: "AUTH_RESTORED", now, edge });
      entry = ports.entry(scope);
    }
    const active = running.get(scope);
    if (active?.attempt === entry?.attempt && active) return;
    active?.controller.abort();
    if (!entry?.attempt || !entry.request || entry.tombstoned) {
      pages.delete(scope);
      buffered.delete(scope);
      offered.delete(scope);
      return;
    }
    if (entry.authWait) {
      if (ports.authReady() && entry.authRetryAt !== null)
        schedule(scope, entry.authRetryAt);
      return;
    }
    if (entry.retryAt > now) {
      schedule(scope, entry.retryAt);
      return;
    }
    const controller = new AbortController();
    const combined = AbortSignal.any([controller.signal, signal]);
    const attempt = entry.attempt;
    const request = entry.request;
    const done = withReplayTimeout(combined, (timed) =>
      withInboxReplayLane(convex as object, scope, timed, (lane) =>
        send(scope, entry!, request, lane),
      ),
    )
      .catch((error: unknown) => {
        if (!current(scope, attempt, request, combined)) return;
        const now = Date.now();
        if (error instanceof ScopeUnauthenticated) {
          ports.transition(scope, { type: "UNAUTHENTICATED", attempt, now });
        } else if (error instanceof ScopeCommitFailure) {
          ports.transition(scope, {
            type: "COMMIT_FAILED",
            attempt,
            now,
            random: Math.random(),
            reason: error.reason,
            nextAttempt: ports.nextAttempt(),
          });
        } else {
          ports.transition(scope, {
            type: "FAILED",
            attempt,
            now,
            random: Math.random(),
          });
        }
      })
      .finally(() => {
        if (running.get(scope)?.controller !== controller) return;
        running.delete(scope);
        wake(scope);
      });
    running.set(scope, { attempt, controller, done });
  }

  signal.addEventListener(
    "abort",
    () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      buffered.clear();
      pages.clear();
      offered.clear();
    },
    { once: true },
  );

  async function drain(scope: string, edge = false) {
    wake(scope, edge);
    while (running.has(scope)) await running.get(scope)?.done;
  }

  function offer(scope: string, range: InlineScopeRange, startSeq: number) {
    offered.set(scope, { range, startSeq });
  }

  return { wake, drain, offer };
}

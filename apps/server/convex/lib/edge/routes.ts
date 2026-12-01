import {
  EDGE_ERROR_CODES,
  EdgeParseError,
  EDGE_PROTOCOL_VERSION,
  TRANSCRIPT_APPEND_MAX_BYTES,
  TRANSCRIPT_APPEND_OPERATION,
  RELAY_SESSION_LIVENESS_CAPABILITY,
  STEER_BATON_CAPABILITY,
  TAKEOVER_FENCE_CAPABILITY,
  parseTakeoverAckRequest,
  parseMoveSourceStoppedRequest,
  negotiateEdgeVersion,
  parseBlobsGetRequest,
  parseClaimRequest,
  parseCommandsNextRequest,
  parseCommandsResultRequest,
  parseDeliverySettleRequest,
  parseDeliveryStartRequest,
  parseEventsAppendRequest,
  parseHeartbeatRequest,
  parseHelloRequest,
  parsePermitsNextRequest,
  parseRelayGrantRequest,
  parseReleaseRequest,
  parseRenewRequest,
  parseTranscriptAppendRequest,
  type EdgeErrorResponse,
  type EdgeParseResult,
  type EventsAppendRequest,
  type EventsAppendResponse,
  type HeartbeatResponse,
  type HelloResponse,
} from "@codecast/edge-contract";
import type { FunctionArgs, HttpRouter } from "convex/server";
import { ConvexError } from "convex/values";
import { internal } from "../../_generated/api";
import { httpAction, type ActionCtx } from "../../_generated/server";
import { machineRelayGrantConfig } from "../../relayGrants";
import { readBodyCapped } from "../tokenHttp";
import { MAX_EDGE_BLOB_BYTES } from "./blob-policy.rules";
import type { AppendResult } from "./runEvents";

const policy = {
  revision: 2,
  heartbeat_interval_ms: 30_000,
  uplink_interval_ms: 250,
  limits: {
    max_batch_events: 100,
    max_batch_bytes: 512 * 1024,
    max_blob_bytes: MAX_EDGE_BLOB_BYTES,
  },
  capabilities: ["heartbeat"],
};
function parkingBudgetBytes(): number | undefined {
  const value = Number(process.env.CODECAST_EDGE_MEMORY_PARKING_BYTES);
  if (
    !Number.isSafeInteger(value) ||
    value <= 0 ||
    value > Number.MAX_SAFE_INTEGER - policy.revision
  )
    return;
  return value;
}
const supportedVersions = new Set([EDGE_PROTOCOL_VERSION]);

function edgeError(
  status: number,
  code: string,
  retryable = false,
  retryAfterMs?: number,
): Response {
  const body: EdgeErrorResponse = {
    v: EDGE_PROTOCOL_VERSION,
    status: "error",
    code,
    retryable,
    ...(retryAfterMs === undefined ? {} : { retry_after_ms: retryAfterMs }),
  };
  return Response.json(body, {
    status,
    headers:
      retryAfterMs === undefined
        ? undefined
        : { "Retry-After": String(Math.ceil(retryAfterMs / 1_000)) },
  });
}

function linkAction<T extends { machine: string; boot: string }>(
  parse: (body: unknown) => EdgeParseResult<T>,
  reply: (body: T) => HelloResponse | HeartbeatResponse,
) {
  return httpAction(async (ctx, request) => {
    const bearer = request.headers
      .get("Authorization")
      ?.match(/^Bearer (\S+)$/i)?.[1];
    if (!bearer) return edgeError(401, EDGE_ERROR_CODES.UNAUTHORIZED);

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return edgeError(400, EDGE_ERROR_CODES.INVALID);
    }
    const parsed = parse(body);
    if (!parsed.ok) return edgeError(400, EDGE_ERROR_CODES.INVALID);

    const response = reply(parsed.value);
    const batonHello =
      "policy" in response
        ? {
            boot: parsed.value.boot,
            capabilities: response.policy.capabilities.filter(
              (
                capability,
              ): capability is
                | typeof STEER_BATON_CAPABILITY
                | typeof TAKEOVER_FENCE_CAPABILITY =>
                capability === STEER_BATON_CAPABILITY ||
                capability === TAKEOVER_FENCE_CAPABILITY,
            ),
          }
        : undefined;
    try {
      const admission = await ctx.runMutation(internal.edgeLink.admit, {
        bearer,
        machine: parsed.value.machine,
        ...(batonHello && { batonHello }),
      });
      if (admission.status === "unauthorized")
        return edgeError(401, EDGE_ERROR_CODES.UNAUTHORIZED);
      if (admission.status === "rate_limited")
        return edgeError(
          429,
          EDGE_ERROR_CODES.RATE_LIMITED,
          true,
          admission.retryAfterMs,
        );
    } catch {
      return edgeError(503, EDGE_ERROR_CODES.UNAVAILABLE, true);
    }
    return Response.json(response);
  });
}

function parseQuarantineConfirmation(body: unknown): EdgeParseResult<{
  machine: string;
  boot: string;
  session: string;
  run: number;
  runtime_id: string;
}> {
  const input = body as Record<string, unknown> | null;
  const parsed = parseCommandsNextRequest({
    v: input?.v,
    machine: input?.machine,
    boot: input?.boot,
  });
  if (!parsed.ok) return parsed;
  const { session, run, runtime_id } = input!;
  if (
    typeof session !== "string" ||
    !session ||
    typeof run !== "number" ||
    !Number.isSafeInteger(run) ||
    run < 1 ||
    typeof runtime_id !== "string" ||
    !runtime_id
  )
    return {
      ok: false,
      error: new EdgeParseError(
        "invalid_value",
        "session",
        "invalid quarantined runtime address",
      ),
    };
  return { ok: true, value: { ...parsed.value, session, run, runtime_id } };
}

function parseRetirementConfirmation(
  body: unknown,
): EdgeParseResult<{ machine: string; boot: string; retirement_id: string }> {
  const input = body as {
    v?: unknown;
    machine?: unknown;
    boot?: unknown;
    retirement_id?: unknown;
  } | null;
  const parsed = parseCommandsNextRequest({
    v: input?.v,
    machine: input?.machine,
    boot: input?.boot,
  });
  if (!parsed.ok) return parsed;
  const retirement_id = input?.retirement_id;
  if (typeof retirement_id !== "string" || !retirement_id.trim())
    return {
      ok: false,
      error: new EdgeParseError(
        "invalid_value",
        "retirement_id",
        "expected a non-empty string",
      ),
    };
  return { ok: true, value: { ...parsed.value, retirement_id } };
}

function workAction<T>(
  parse: (body: unknown) => EdgeParseResult<T>,
  run: (
    ctx: ActionCtx,
    bearer: string,
    body: T,
  ) => Promise<
    | Response
    | { status: string; retry_after_ms?: number }
    | EventsAppendResponse
  >,
  options?: {
    operation?: "renew" | "blob" | "relay_grant" | "transcript";
    maxBodyBytes?: number;
    batches?: (body: T) => number;
  },
) {
  return httpAction(async (ctx, request) => {
    const bearer = request.headers
      .get("Authorization")
      ?.match(/^Bearer (\S+)$/i)?.[1];
    if (!bearer) return edgeError(401, EDGE_ERROR_CODES.UNAUTHORIZED);

    let body: unknown;
    try {
      const bytes = await readBodyCapped(
        request,
        options?.maxBodyBytes ??
          (options?.batches ? policy.limits.max_batch_bytes : 64 * 1024),
      );
      if (!bytes) return edgeError(413, EDGE_ERROR_CODES.TOO_LARGE);
      body = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      );
    } catch {
      return edgeError(400, EDGE_ERROR_CODES.INVALID);
    }
    const parsed = parse(body);
    if (!parsed.ok) return edgeError(400, EDGE_ERROR_CODES.INVALID);

    try {
      if (!(await ctx.runQuery(internal.edgeLink.isDeviceBearer, { bearer })))
        return edgeError(401, EDGE_ERROR_CODES.UNAUTHORIZED);
      const admission = options?.batches
        ? await ctx.runMutation(internal.edgeLink.admitEvents, {
            bearer,
            batches: options.batches(parsed.value),
          })
        : await ctx.runMutation(internal.edgeLink.admit, {
            bearer,
            operation: options?.operation,
          });
      if (admission.status === "unauthorized")
        return edgeError(401, EDGE_ERROR_CODES.UNAUTHORIZED);
      if (admission.status === "rate_limited")
        return edgeError(
          429,
          EDGE_ERROR_CODES.RATE_LIMITED,
          true,
          admission.retryAfterMs,
        );

      const response = await run(ctx, bearer, parsed.value);
      if (response instanceof Response) return response;
      const retryAfter =
        "retry_after_ms" in response ? response.retry_after_ms : undefined;
      return Response.json(response, {
        headers:
          retryAfter === undefined
            ? undefined
            : { "Retry-After": String(Math.ceil(retryAfter / 1_000)) },
      });
    } catch (error) {
      if (error instanceof ConvexError) {
        if (error.data === "edge-events-limit")
          return edgeError(413, EDGE_ERROR_CODES.TOO_LARGE);
        if (error.data === EDGE_ERROR_CODES.INVALID)
          return edgeError(422, EDGE_ERROR_CODES.INVALID);
        if (error.data === EDGE_ERROR_CODES.NOT_FOUND)
          return edgeError(404, EDGE_ERROR_CODES.NOT_FOUND);
        if (error.data === EDGE_ERROR_CODES.TOO_LARGE)
          return edgeError(413, EDGE_ERROR_CODES.TOO_LARGE);
        if (error.data === "resolution_evidence_required")
          return edgeError(422, error.data);
      }
      if (
        options?.operation === "transcript" &&
        error instanceof Error &&
        /ArgumentValidationError|^Validator error:/.test(error.message)
      )
        return edgeError(400, EDGE_ERROR_CODES.INVALID);
      return edgeError(503, EDGE_ERROR_CODES.UNAVAILABLE, true, 1_000);
    }
  });
}

async function appendEvents(
  ctx: ActionCtx,
  bearer: string,
  body: EventsAppendRequest,
): Promise<EventsAppendResponse> {
  const results: AppendResult[] = [];
  for (const batch of body.batches) {
    results.push(
      await ctx.runMutation(internal.edgeRunLease.append, {
        bearer,
        conversation_id: batch.session,
        run: batch.run,
        fencing_token: batch.fencing_token,
        events_json: JSON.stringify(batch.events),
        abandon_terminal_seq: batch.abandon_terminal_seq,
      }),
    );
  }
  return { v: EDGE_PROTOCOL_VERSION, results };
}

export function registerEdgeRoutes(http: HttpRouter) {
  http.route({
    path: `/edge/v1/${TRANSCRIPT_APPEND_OPERATION}`,
    method: "POST",
    handler: workAction(
      parseTranscriptAppendRequest,
      async (ctx, bearer, { batch_id, writes }): Promise<Response> => {
        const result = await ctx.runMutation(
          internal.edgeLink.appendTranscripts,
          {
            bearer,
            batch_id,
            writes: writes as FunctionArgs<
              typeof internal.edgeLink.appendTranscripts
            >["writes"],
          },
        );
        if (result === "unauthorized")
          return edgeError(401, EDGE_ERROR_CODES.UNAUTHORIZED);
        if (result === "conflict")
          return edgeError(409, EDGE_ERROR_CODES.INVALID);
        return Response.json(result);
      },
      {
        operation: "transcript",
        maxBodyBytes: TRANSCRIPT_APPEND_MAX_BYTES,
      },
    ),
  });
  http.route({
    path: "/edge/v1/hello",
    method: "POST",
    handler: linkAction(parseHelloRequest, (body): HelloResponse => {
      const version = negotiateEdgeVersion(body.versions, supportedVersions);
      if (version.status !== "ok") return version;
      const budget = parkingBudgetBytes();
      return {
        ...version,
        policy: {
          ...policy,
          ...(budget && {
            revision: policy.revision + budget,
            parking: { agent_rss_budget_bytes: budget },
          }),
          capabilities: [
            ...policy.capabilities,
            STEER_BATON_CAPABILITY,
            ...(body.capabilities.includes(STEER_BATON_CAPABILITY)
              ? [TAKEOVER_FENCE_CAPABILITY]
              : []),
            ...(machineRelayGrantConfig()
              ? [RELAY_SESSION_LIVENESS_CAPABILITY]
              : []),
          ].filter((capability) => body.capabilities.includes(capability)),
        },
      };
    }),
  });
  http.route({
    path: "/edge/v1/heartbeat",
    method: "POST",
    handler: linkAction(parseHeartbeatRequest, (): HeartbeatResponse => ({
      v: EDGE_PROTOCOL_VERSION,
      policy_revision: policy.revision + (parkingBudgetBytes() ?? 0),
    })),
  });
  http.route({
    path: "/edge/v1/claim",
    method: "POST",
    handler: workAction(
      parseClaimRequest,
      (ctx, bearer, { session, machine, boot, claim_id }) =>
        ctx.runMutation(internal.edgeRunLease.claim, {
          bearer,
          conversation_id: session,
          machine,
          boot,
          claim_id,
        }),
    ),
  });
  http.route({
    path: "/edge/v1/renew",
    method: "POST",
    handler: workAction(
      parseRenewRequest,
      (ctx, bearer, { session, run, fencing_token, stopping }) =>
        ctx.runMutation(internal.edgeRunLease.renew, {
          bearer,
          conversation_id: session,
          run,
          fencing_token,
          stopping,
        }),
      { operation: "renew" },
    ),
  });
  http.route({
    path: "/edge/v1/relay-grant",
    method: "POST",
    handler: workAction(
      parseRelayGrantRequest,
      (ctx, bearer, { sessions }) =>
        ctx.runMutation(internal.relayGrants.mintMachineLiveness, {
          bearer,
          sessions,
        }),
      { operation: "relay_grant" },
    ),
  });
  http.route({
    path: "/edge/v1/release",
    method: "POST",
    handler: workAction(
      parseReleaseRequest,
      (ctx, bearer, { session, run, fencing_token }) =>
        ctx.runMutation(internal.edgeRunLease.release, {
          bearer,
          conversation_id: session,
          run,
          fencing_token,
        }),
    ),
  });
  http.route({
    path: "/edge/v1/events.append",
    method: "POST",
    handler: workAction(parseEventsAppendRequest, appendEvents, {
      batches: ({ batches }) => {
        let count = 0;
        for (const { events } of batches) {
          count += events.length;
          if (count > policy.limits.max_batch_events)
            throw new ConvexError("edge-events-limit");
          for (const event of events) {
            if (
              (event.turn?.length ?? 0) > 256 ||
              ((event.kind === "prompt.opened" ||
                event.kind === "prompt.settled") &&
                event.body.prompt_id.length > 256)
            )
              throw new ConvexError("edge-events-limit");
          }
        }
        return batches.length;
      },
    }),
  });
  http.route({
    path: "/edge/v1/boot.reconciled",
    method: "POST",
    handler: workAction(
      parseCommandsNextRequest,
      (ctx, bearer, { machine, boot }) =>
        ctx.runMutation(internal.edgeOwnedLaunch.confirmBootReconciliation, {
          bearer,
          machine,
          boot,
        }),
    ),
  });
  http.route({
    path: "/edge/v1/runtime.quarantine-stopped",
    method: "POST",
    handler: workAction(parseQuarantineConfirmation, (ctx, bearer, address) =>
      ctx.runMutation(internal.edgeOwnedLaunch.confirmQuarantinedStopped, {
        ...address,
        bearer,
      }),
    ),
  });
  http.route({
    path: "/edge/v1/worktree-retirement.confirm",
    method: "POST",
    handler: workAction(
      parseRetirementConfirmation,
      (ctx, bearer, { machine, boot, retirement_id }) =>
        ctx.runMutation(internal.edgeOwnedLaunch.confirmWorktreeRetired, {
          bearer,
          machine,
          boot,
          retirement_id,
        }),
    ),
  });
  http.route({
    path: "/edge/v1/commands.next",
    method: "POST",
    handler: workAction(
      parseCommandsNextRequest,
      (ctx, bearer, { machine, boot }) =>
        ctx.runMutation(internal.permissions.nextEdgePromptAnswer, {
          bearer,
          machine,
          boot,
        }),
    ),
  });
  http.route({
    path: "/edge/v1/commands.result",
    method: "POST",
    handler: workAction(
      parseCommandsResultRequest,
      (ctx, bearer, { machine, boot, command_id, claim }) =>
        ctx.runMutation(internal.permissions.finishEdgePromptAnswer, {
          bearer,
          machine,
          boot,
          command_id,
          claim,
        }),
    ),
  });
  http.route({
    path: "/edge/v1/permits.next",
    method: "POST",
    handler: workAction(parsePermitsNextRequest, (ctx, bearer, body) =>
      ctx.runMutation(internal.edgeDelivery.next, { ...body, bearer }),
    ),
  });
  http.route({
    path: "/edge/v1/takeover.ack",
    method: "POST",
    handler: workAction(parseTakeoverAckRequest, (ctx, bearer, body) =>
      ctx.runMutation(internal.edgeDelivery.takeoverAck, { ...body, bearer }),
    ),
  });
  http.route({
    path: "/edge/v1/move.source-stopped",
    method: "POST",
    handler: workAction(
      parseMoveSourceStoppedRequest,
      async (ctx, bearer, body) => {
        try {
          const status = await ctx.runMutation(
            internal.edgeRunLease.confirmMoveSourceStop,
            {
              bearer,
              conversation_id: body.session,
              move_id: body.move_id,
              run: body.run,
              daemon_boot_id: body.boot,
              parked: body.parked,
              runtime_id: body.runtime,
              fencing_token: body.fencing_token,
            },
          );
          return { v: EDGE_PROTOCOL_VERSION, status };
        } catch (error) {
          if (error instanceof ConvexError)
            return { v: EDGE_PROTOCOL_VERSION, status: "stale" as const };
          throw error;
        }
      },
    ),
  });
  http.route({
    path: "/edge/v1/delivery.start",
    method: "POST",
    handler: workAction(parseDeliveryStartRequest, (ctx, bearer, body) =>
      ctx.runMutation(internal.edgeDelivery.start, { ...body, bearer }),
    ),
  });
  http.route({
    path: "/edge/v1/blobs.get",
    method: "POST",
    handler: workAction(
      parseBlobsGetRequest,
      async (ctx, bearer, body) => {
        const query = { ...body, bearer };
        const image = await ctx.runQuery(internal.edgeDelivery.getBlob, query);
        if (!image) return edgeError(404, EDGE_ERROR_CODES.NOT_FOUND);
        const blob = await ctx.storage.get(image.storageId);
        if (!blob) return edgeError(404, EDGE_ERROR_CODES.NOT_FOUND);
        if (blob.size > MAX_EDGE_BLOB_BYTES)
          return edgeError(413, EDGE_ERROR_CODES.TOO_LARGE);
        const bytes = await readBodyCapped(
          new Response(blob.stream()),
          MAX_EDGE_BLOB_BYTES,
        );
        if (!bytes) return edgeError(413, EDGE_ERROR_CODES.TOO_LARGE);
        const refreshed = await ctx
          .runQuery(internal.edgeDelivery.getBlob, query)
          .catch((error: unknown) => {
            if (error instanceof ConvexError) return null;
            throw error;
          });
        if (
          !refreshed ||
          refreshed.storageId !== image.storageId ||
          refreshed.contentType !== image.contentType
        )
          return edgeError(404, EDGE_ERROR_CODES.NOT_FOUND);
        return new Response(bytes.buffer as ArrayBuffer, {
          headers: {
            "Content-Type": image.contentType,
            "X-Content-Type-Options": "nosniff",
            "Content-Disposition": "attachment",
            "Cache-Control": "private, no-store",
          },
        });
      },
      { operation: "blob" },
    ),
  });
  http.route({
    path: "/edge/v1/delivery.settle",
    method: "POST",
    handler: workAction(parseDeliverySettleRequest, (ctx, bearer, body) => {
      if (body.outcome === "stale" && body.intent !== "steer")
        throw new ConvexError(EDGE_ERROR_CODES.INVALID);
      return ctx.runMutation(internal.edgeDelivery.settle, {
        ...body,
        outcome: body.outcome,
        bearer,
      });
    }),
  });
}

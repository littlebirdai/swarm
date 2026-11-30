import {
  array,
  boolean,
  EdgeParseError,
  nonEmptyString,
  nullable,
  object,
  oneOf,
  optional,
  owns,
  parser,
  positiveInteger,
  responseObject,
  string,
  tagged,
} from "./parse";
import { readV1 } from "./version";
import { response } from "./response";
import { fence } from "./claims";
import { readExpectedTurn, readObservedTurn } from "./expected";
import { readTakeoverFence } from "./takeover";

export const actorFields = {
  kind: oneOf("person", "agent"),
  id: nonEmptyString,
};
export const actor = object(actorFields);
export const blobFields = { blob_id: nonEmptyString };

const blobsGetRequest = object({
  v: readV1,
  ...fence,
  attempt_id: nonEmptyString,
  ...blobFields,
});

const delivery = {
  ...fence,
  delivery_id: nonEmptyString,
  attempt_id: nonEmptyString,
  seq: positiveInteger,
  intent: oneOf("steer", "queue"),
};
const requestDelivery = { ...delivery, sender: actor };
const responseDelivery = { ...delivery, sender: responseObject(actorFields) };
const inputPart = tagged("type", {
  text: responseObject({ type: oneOf("text"), text: string }),
  blob: responseObject({
    type: oneOf("blob"),
    ...blobFields,
    content_type: nonEmptyString,
  }),
});

const permitsNextRequest = object({ v: readV1, ...fence });
const permitFields = {
  v: readV1,
  status: oneOf("permit"),
  ...responseDelivery,
  state: oneOf("new", "started"),
  input: array(inputPart),
};
const permitsNextResponse = response(
  tagged("status", {
    permit: tagged("intent", {
      queue: responseObject({
        ...permitFields,
        intent: oneOf("queue"),
        expected: optional(readExpectedTurn),
      }),
      steer: responseObject({
        ...permitFields,
        intent: oneOf("steer"),
        baton_token: nullable(positiveInteger),
        expected: responseObject({
          kind: oneOf("turn"),
          turn: nonEmptyString,
        }),
      }),
    }),
    takeover_fence: readTakeoverFence,
    empty: responseObject({ v: readV1, status: oneOf("empty") }),
    stale: responseObject({ v: readV1, status: oneOf("stale") }),
  }),
);
export const BATON_CONVERTED_START_REASON = "baton-converted";
const deliveryStartRequest = object({ v: readV1, ...requestDelivery });
const startedAttempt = responseObject({
  v: readV1,
  status: oneOf("started", "already_started"),
  ...responseDelivery,
  input: optional(array(inputPart)),
});
const deliveryStartResponse = response(
  tagged("status", {
    started: startedAttempt,
    already_started: startedAttempt,
    rejected: responseObject({
      v: readV1,
      status: oneOf("rejected"),
      reason: nonEmptyString,
    }),
  }),
);

const settlement = { v: readV1, ...requestDelivery, detail: optional(string) };
const applied = { ...settlement, outcome: oneOf("applied") };
const failed = { ...settlement, outcome: oneOf("failed"), retryable: boolean };
const settledAttempt = object({
  ...settlement,
  outcome: oneOf("duplicate", "rejected", "in_doubt"),
});
const initialSettlement = tagged("outcome", {
  applied: object(applied),
  duplicate: settledAttempt,
  rejected: settledAttempt,
  in_doubt: settledAttempt,
  failed: object(failed),
  stale: object({
    ...settlement,
    outcome: oneOf("stale"),
    observed: readObservedTurn,
  }),
});
const evidence = {
  resolution_evidence: (value: unknown, path: string) => {
    const proof = string(value, path);
    if (!proof.trim())
      throw new EdgeParseError(
        "invalid_value",
        path,
        "expected non-blank evidence",
      );
    return proof;
  },
};
const resolution = tagged("outcome", {
  applied: object({ ...applied, ...evidence }),
  failed: object({ ...failed, ...evidence }),
});
const deliverySettleRequest = (value: unknown, path: string) =>
  typeof value === "object" &&
  value !== null &&
  owns(value, "resolution_evidence")
    ? resolution(value, path)
    : initialSettlement(value, path);
const deliverySettleResponse = response(
  responseObject({
    v: readV1,
    status: oneOf("recorded", "duplicate", "stale"),
  }),
);

export type BlobsGetRequest = ReturnType<typeof blobsGetRequest>;
export type PermitsNextRequest = ReturnType<typeof permitsNextRequest>;
export type PermitsNextResponse = ReturnType<typeof permitsNextResponse>;
export type DeliveryStartRequest = ReturnType<typeof deliveryStartRequest>;
export type DeliveryStartResponse = ReturnType<typeof deliveryStartResponse>;
export type DeliveryResolutionRequest = ReturnType<typeof resolution>;
export type DeliverySettleRequest = ReturnType<typeof deliverySettleRequest>;
export type DeliverySettleResponse = ReturnType<typeof deliverySettleResponse>;

export const parseBlobsGetRequest = parser(blobsGetRequest);
export const parsePermitsNextRequest = parser(permitsNextRequest);
export const parsePermitsNextResponse = parser(permitsNextResponse);
export const parseDeliveryStartRequest = parser(deliveryStartRequest);
export const parseDeliveryStartResponse = parser(deliveryStartResponse);
export const parseDeliverySettleRequest = parser(deliverySettleRequest);
export const parseDeliverySettleResponse = parser(deliverySettleResponse);

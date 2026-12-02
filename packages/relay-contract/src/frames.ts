import {
  grantRefusal,
  hub,
  hubResponse,
  machineHub,
  machineHubResponse,
  machineSignal,
  RELAY_MAX_GRANTS_PER_TOKEN,
  sessionHub,
  sessionHubResponse,
  terminalHub,
  terminalHubResponse,
} from "./authorization";
import {
  array,
  boolean,
  count,
  fraction,
  id,
  nonEmptyText,
  nullable,
  object,
  oneOf,
  parser,
  positive,
  type Reader,
  RelayParseError,
  responseObject,
  RELAY_MAX_TERMINAL_FRAME_BYTES,
  string,
  tagged,
  text,
  token,
} from "./read";
import {
  relayFrameLimit,
  RELAY_SERVER_ENVELOPE_BYTES,
  TERMINAL_MAX_CLIPBOARD_BYTES,
  TERMINAL_MAX_INPUT_BYTES,
  TERMINAL_MAX_SCREEN_BYTES,
} from "./terminal-stream";

const versions = array(positive, 1, 8);
const capabilities = array(string(/^[a-z][a-z0-9_]{0,31}$/), 0, 16);
const v1 = { v: oneOf(1) };
const session = { ...v1, hub: sessionHub };
const machine = { ...v1, hub: machineHub };
const draftCursor = { revision: count, anchor: count, head: count };
const readingCursor = { message_id: id, offset: fraction };
export const RELAY_MAX_DRAFT_TEXT_BYTES = 6000;
const draftText = text(RELAY_MAX_DRAFT_TEXT_BYTES, 1);
const draftPreview = { text: draftText };
const draftClaim = {
  user_id: id,
  text: draftText,
  how: oneOf("joint", "composer", "session"),
};
const presence = { ...session, type: oneOf("presence") };
const active = { state: oneOf("active"), in_draft: boolean };
const left = { state: oneOf("left"), in_draft: oneOf(false) };
const grantRequest = { ...v1, request_id: id };
const terminal = { ...v1, hub: terminalHub };
const terminalResponse = { ...v1, hub: terminalHubResponse };
const screen = {
  text: text(TERMINAL_MAX_SCREEN_BYTES),
  cols: positive,
  rows: positive,
  cursor_x: count,
  cursor_y: count,
};
const paneError = text(256, 1);
const clipboardText = text(TERMINAL_MAX_CLIPBOARD_BYTES, 1);
const inputData = string(
  new RegExp(`^(?:[0-9a-f]{2}){1,${TERMINAL_MAX_INPUT_BYTES}}$`),
);
const terminalWatch = { interactive: boolean, stream_id: id };
const terminalInput = { stream_id: id, input_seq: positive, data: inputData };

function terminalFrame<T extends { screen: unknown; error: unknown }>(
  read: Reader<T>,
): Reader<T> {
  return (value, path) => {
    const parsed = read(value, path);
    if ((parsed.screen === null) === (parsed.error === null)) {
      throw new RelayParseError("invalid_field", `${path}.screen`);
    }
    return parsed;
  };
}

const clientFrame = tagged("type", {
  connect: object({
    type: oneOf("connect"),
    versions,
    capabilities,
    token,
  }),
  grant_update: object({ ...grantRequest, type: oneOf("grant_update"), token }),
  grant_release: object({
    ...grantRequest,
    type: oneOf("grant_release"),
    hubs: array(hub, 1, RELAY_MAX_GRANTS_PER_TOKEN),
  }),
  subscribe: object({ ...v1, type: oneOf("subscribe"), hub }),
  unsubscribe: object({ ...v1, type: oneOf("unsubscribe"), hub }),
  presence: tagged("state", {
    active: object({ ...presence, ...active }),
    left: object({ ...presence, ...left }),
  }),
  draft_cursor: object({
    ...session,
    type: oneOf("draft_cursor"),
    cursor: nullable(object(draftCursor)),
  }),
  reading_cursor: object({
    ...session,
    type: oneOf("reading_cursor"),
    cursor: nullable(object(readingCursor)),
  }),
  draft_preview: object({
    ...session,
    type: oneOf("draft_preview"),
    preview: nullable(object(draftPreview)),
  }),
  draft_claim: object({
    ...session,
    type: oneOf("draft_claim"),
    claim: object(draftClaim),
  }),
  baton_heartbeat: object({ ...session, type: oneOf("baton_heartbeat") }),
  session_liveness: object({
    ...session,
    type: oneOf("session_liveness"),
    run: positive,
  }),
  token_delta: object({
    ...session,
    type: oneOf("token_delta"),
    run: positive,
    turn: id,
    message_id: id,
    delta_seq: positive,
    text: nonEmptyText,
  }),
  machine_liveness: object({ ...machine, type: oneOf(machineSignal) }),
  terminal_frame: terminalFrame(
    object({
      ...terminal,
      type: oneOf("terminal_frame"),
      frame_seq: positive,
      screen: nullable(object(screen)),
      error: nullable(paneError),
    }),
  ),
  terminal_clipboard: object({
    ...terminal,
    type: oneOf("terminal_clipboard"),
    text: clipboardText,
  }),
  terminal_watch: object({
    ...terminal,
    type: oneOf("terminal_watch"),
    ...terminalWatch,
  }),
  terminal_input: object({
    ...terminal,
    type: oneOf("terminal_input"),
    ...terminalInput,
  }),
});

const ordering = { ...v1, connection_id: id, seq: positive };
const presenceResponse = {
  ...ordering,
  hub: sessionHubResponse,
  user_id: id,
  type: oneOf("presence"),
};
const timedSignal = { ...ordering, ttl_ms: positive };
const userSignal = { ...timedSignal, hub: sessionHubResponse, user_id: id };
const grantResponse = { ...grantRequest, type: oneOf("grant_result") };
const subscription = { ...v1, type: oneOf("subscription"), hub: hubResponse };

function cursorResponse<const Kind extends string, T>(
  type: Kind,
  cursor: Reader<T>,
) {
  const read = responseObject({
    ...userSignal,
    type: oneOf(type),
    cursor: nullable(cursor),
    ttl_ms: count,
  });
  return (value: unknown, path: string) => {
    const parsed = read(value, path);
    if ((parsed.cursor === null) !== (parsed.ttl_ms === 0)) {
      throw new RelayParseError("invalid_field", `${path}.ttl_ms`);
    }
    return parsed;
  };
}

function previewResponse() {
  const read = responseObject({
    ...userSignal,
    type: oneOf("draft_preview"),
    preview: nullable(responseObject(draftPreview)),
    ttl_ms: count,
  });
  return (value: unknown, path: string) => {
    const parsed = read(value, path);
    if ((parsed.preview === null) !== (parsed.ttl_ms === 0)) {
      throw new RelayParseError("invalid_field", `${path}.ttl_ms`);
    }
    return parsed;
  };
}

const relayFrame = tagged("type", {
  hello: tagged("status", {
    ok: responseObject({
      type: oneOf("hello"),
      status: oneOf("ok"),
      version: positive,
      capabilities,
      connection_id: id,
      ttl_ms: positive,
    }),
    incompatible_version: responseObject({
      type: oneOf("hello"),
      status: oneOf("incompatible_version"),
      supported_versions: versions,
    }),
    unauthorized: responseObject({
      type: oneOf("hello"),
      status: oneOf("unauthorized"),
    }),
    unavailable: responseObject({
      type: oneOf("hello"),
      status: oneOf("unavailable"),
      retry_after_ms: count,
    }),
  }),
  grant_result: tagged("status", {
    applied: responseObject({
      ...grantResponse,
      status: oneOf("applied"),
      ttl_ms: positive,
    }),
    released: responseObject({ ...grantResponse, status: oneOf("released") }),
    refused: responseObject({
      ...grantResponse,
      status: oneOf("refused"),
      code: grantRefusal,
    }),
  }),
  subscription: tagged("status", {
    subscribed: responseObject({
      ...subscription,
      status: oneOf("subscribed"),
    }),
    denied: responseObject({ ...subscription, status: oneOf("denied") }),
    unsubscribed: responseObject({
      ...subscription,
      status: oneOf("unsubscribed"),
      reason: oneOf("requested", "released", "expired"),
    }),
  }),
  presence: tagged("state", {
    active: responseObject({
      ...presenceResponse,
      ...active,
      ttl_ms: positive,
    }),
    left: responseObject({ ...presenceResponse, ...left, ttl_ms: oneOf(0) }),
  }),
  draft_cursor: cursorResponse("draft_cursor", responseObject(draftCursor)),
  reading_cursor: cursorResponse(
    "reading_cursor",
    responseObject(readingCursor),
  ),
  draft_preview: previewResponse(),
  draft_claim: responseObject({
    ...userSignal,
    type: oneOf("draft_claim"),
    claim: responseObject(draftClaim),
  }),
  baton_heartbeat: responseObject({
    ...userSignal,
    type: oneOf("baton_heartbeat"),
  }),
  session_liveness: responseObject({
    ...timedSignal,
    hub: sessionHubResponse,
    machine_id: id,
    type: oneOf("session_liveness"),
    run: positive,
  }),
  token_delta: responseObject({
    ...timedSignal,
    hub: sessionHubResponse,
    machine_id: id,
    type: oneOf("token_delta"),
    run: positive,
    turn: id,
    message_id: id,
    delta_seq: positive,
    text: nonEmptyText,
  }),
  machine_liveness: responseObject({
    ...timedSignal,
    hub: machineHubResponse,
    type: oneOf(machineSignal),
  }),
  terminal_frame: terminalFrame(
    responseObject({
      ...timedSignal,
      ...terminalResponse,
      machine_id: id,
      type: oneOf("terminal_frame"),
      frame_seq: positive,
      screen: nullable(responseObject(screen)),
      error: nullable(paneError),
    }),
  ),
  terminal_clipboard: responseObject({
    ...timedSignal,
    ...terminalResponse,
    machine_id: id,
    type: oneOf("terminal_clipboard"),
    text: clipboardText,
  }),
  terminal_watch: responseObject({
    ...timedSignal,
    ...terminalResponse,
    user_id: id,
    type: oneOf("terminal_watch"),
    ...terminalWatch,
  }),
  terminal_input: responseObject({
    ...timedSignal,
    ...terminalResponse,
    user_id: id,
    type: oneOf("terminal_input"),
    ...terminalInput,
  }),
});

export type RelayClientFrame = ReturnType<typeof clientFrame>;
export type RelayServerFrame = ReturnType<typeof relayFrame>;
export const parseRelayClientFrame = parser(
  clientFrame,
  RELAY_MAX_TERMINAL_FRAME_BYTES,
  (frame) => relayFrameLimit(frame.type),
);
export const parseRelayServerFrame = parser(
  relayFrame,
  RELAY_MAX_TERMINAL_FRAME_BYTES + RELAY_SERVER_ENVELOPE_BYTES,
  (frame) =>
    frame.type.startsWith("terminal_") ||
    frame.type === "draft_preview" ||
    frame.type === "draft_claim"
      ? relayFrameLimit(frame.type) + RELAY_SERVER_ENVELOPE_BYTES
      : relayFrameLimit(frame.type),
);

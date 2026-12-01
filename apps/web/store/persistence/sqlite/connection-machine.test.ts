import { expect, test } from "bun:test";
import ts from "typescript";
import { epoch } from "./__tests__/ownership-harness";
import {
  initialConnectionState,
  transitionConnection,
  type ConnectionEvent,
  type ConnectionState,
  type PurgeRequest,
} from "./connection-machine";

const file = epoch();
const request: PurgeRequest = { kind: "reset", principal: "A" };
const switchAccount: PurgeRequest = { kind: "switch", principal: "B" };
const idle = initialConnectionState(false);
const states = {
  cold: idle,
  warmSpare: initialConnectionState(true),
  signedOut: { ...idle, kind: "signedOut" },
  tokenHold: { ...idle, kind: "tokenHold" },
  heldPurge: { ...idle, kind: "tokenHold", waiting: request },
  ownerRead: { ...idle, kind: "ownerRead" },
  workerOpening: { ...idle, kind: "workerOpening", epoch: file },
  owner: {
    ...idle,
    kind: "ready",
    role: "owner",
    epoch: file,
    workerId: "owner",
  },
  peer: {
    ...idle,
    kind: "ready",
    role: "peer",
    epoch: file,
    workerId: "owner",
  },
  rotating: {
    ...idle,
    kind: "rotating",
    phase: "lock",
    epoch: file,
    unhealthy: 1,
  },
  copying: {
    ...idle,
    kind: "rotating",
    phase: "copy",
    epoch: file,
    unhealthy: 1,
  },
  draining: {
    ...idle,
    kind: "draining",
    epoch: file,
    role: "owner",
    workerId: "owner",
    exit: "cold",
  },
  quiesced: { ...idle, kind: "quiesced", epoch: file },
  memoryOnly: {
    ...idle,
    kind: "memoryOnly",
    reason: "opfs",
    attachedAccount: file,
  },
  panel: { ...idle, kind: "memoryOnly", reason: "panelNoOwner" },
  queued: { ...idle, kind: "purging", phase: "queued", request },
  purging: {
    ...idle,
    kind: "purging",
    phase: "locked",
    request,
    waiting: switchAccount,
  },
  closed: { ...idle, kind: "closed" },
} as const satisfies Record<string, ConnectionState>;

const cases: [keyof typeof states, ConnectionEvent, ConnectionState["kind"]][] =
  [
    ["warmSpare", { type: "claim" }, "ownerRead"],
    ["warmSpare", { type: "boot" }, "warmSpare"],
    ["cold", { type: "boot" }, "ownerRead"],
    ["cold", { type: "resume" }, "ownerRead"],
    ["cold", { type: "pageshow" }, "ownerRead"],
    ["cold", { type: "tokenHeld", source: "own" }, "tokenHold"],
    ["signedOut", { type: "tokenChanged", source: "sibling" }, "ownerRead"],
    ["signedOut", { type: "tokenHeld", source: "sibling" }, "tokenHold"],
    ["tokenHold", { type: "tokenReleased", source: "sibling" }, "ownerRead"],
    ["heldPurge", { type: "tokenReleased", source: "own" }, "purging"],
    [
      "tokenHold",
      { type: "purge", request: switchAccount, token: "unreadable" },
      "purging",
    ],
    [
      "heldPurge",
      { type: "purge", request: switchAccount, token: "unparsable" },
      "tokenHold",
    ],
    ["heldPurge", { type: "purge", request, token: "unreadable" }, "tokenHold"],
    ["ownerRead", { type: "signedOut" }, "signedOut"],
    ["ownerRead", { type: "readOwner", epoch: file }, "workerOpening"],
    ["ownerRead", { type: "memory", reason: "idbUnavailable" }, "memoryOnly"],
    ["ownerRead", { type: "memory", reason: "idbBlocked" }, "memoryOnly"],
    ["ownerRead", { type: "memory", reason: "ownerBusy" }, "memoryOnly"],
    ["ownerRead", { type: "memory", reason: "epochStore" }, "memoryOnly"],
    ["ownerRead", { type: "memory", reason: "schemaNewer" }, "memoryOnly"],
    ["ownerRead", { type: "pagehide" }, "cold"],
    ["ownerRead", { type: "freeze" }, "cold"],
    [
      "workerOpening",
      { type: "ready", epoch: file, role: "owner", workerId: "W" },
      "ready",
    ],
    [
      "workerOpening",
      { type: "ready", epoch: file, role: "peer", workerId: "W" },
      "ready",
    ],
    [
      "workerOpening",
      { type: "ready", epoch: epoch(2), role: "peer", workerId: "W" },
      "workerOpening",
    ],
    ["workerOpening", { type: "unhealthy", epoch: file }, "rotating"],
    ["workerOpening", { type: "memory", reason: "panelNoOwner" }, "memoryOnly"],
    ["workerOpening", { type: "memory", reason: "opfs" }, "memoryOnly"],
    ["peer", { type: "peerClosing" }, "workerOpening"],
    ["peer", { type: "lockGranted", epoch: file }, "workerOpening"],
    ["owner", { type: "unhealthy", epoch: file }, "rotating"],
    ["owner", { type: "visibilityHidden" }, "ready"],
    ["owner", { type: "pagehide" }, "draining"],
    ["peer", { type: "freeze" }, "cold"],
    ["draining", { type: "drainDone" }, "cold"],
    ["rotating", { type: "rotationPhase", phase: "quiesce" }, "rotating"],
    ["rotating", { type: "rotationPhase", phase: "copy" }, "rotating"],
    ["rotating", { type: "awaitRotation", epoch: file }, "ownerRead"],
    [
      "copying",
      { type: "ready", epoch: epoch(2), role: "owner", workerId: "W" },
      "ready",
    ],
    ["copying", { type: "copyFail" }, "rotating"],
    ["copying", { type: "quiesce", epoch: file }, "rotating"],
    ["quiesced", { type: "quiesceEnded" }, "ownerRead"],
    [
      "quiesced",
      { type: "epochChanged", epoch: epoch(2), schemaVersion: 116 },
      "ownerRead",
    ],
    [
      "quiesced",
      { type: "epochChanged", epoch: file, schemaVersion: 116 },
      "quiesced",
    ],
    ["quiesced", { type: "storageCleared" }, "ownerRead"],
    ["quiesced", { type: "opfsQuota", epochId: "v116-a1-g1" }, "memoryOnly"],
    ["panel", { type: "ownerReady" }, "ownerRead"],
    ["memoryOnly", { type: "ownerReady" }, "memoryOnly"],
    [
      "memoryOnly",
      { type: "epochChanged", epoch: epoch(2), schemaVersion: 116 },
      "memoryOnly",
    ],
    [
      "memoryOnly",
      { type: "epochChanged", epoch: epoch(1, 2), schemaVersion: 116 },
      "ownerRead",
    ],
    ["queued", { type: "purgeLocked" }, "purging"],
    [
      "queued",
      { type: "purge", request: switchAccount, token: "readable" },
      "purging",
    ],
    [
      "purging",
      { type: "purgeFinished", result: "hold", retry: true },
      "tokenHold",
    ],
    [
      "purging",
      { type: "purgeFinished", result: "reboot", retry: false },
      "purging",
    ],
  ];

for (const state of [
  "owner",
  "peer",
  "draining",
  "workerOpening",
  "rotating",
] as const) {
  cases.push([state, { type: "quiesce", epoch: file }, "quiesced"]);
  cases.push([
    state,
    { type: "opfsQuota", epochId: "v116-a1-g1" },
    state === "draining" ? "draining" : "memoryOnly",
  ]);
  cases.push([
    state,
    {
      type: "epochChanged",
      epoch: { ...file, schemaVersion: 117 },
      schemaVersion: 116,
    },
    "memoryOnly",
  ]);
  cases.push([
    state,
    { type: "epochChanged", epoch: epoch(1, 2), schemaVersion: 116 },
    "ownerRead",
  ]);
  cases.push([state, { type: "cacheCleared", accountEpoch: 2 }, "ownerRead"]);
  cases.push([state, { type: "storageCleared" }, "ownerRead"]);
}
for (const state of Object.keys(states) as (keyof typeof states)[])
  cases.push([
    state,
    { type: "close" },
    state === "draining" ? "draining" : "closed",
  ]);

for (const [from, event, to] of cases)
  test(`${from} × ${event.type} → ${to}`, () => {
    expect(transitionConnection(states[from], event).kind).toBe(to);
  });

const standbyEvents = {
  claim: { type: "claim" },
  boot: { type: "boot" },
  resume: { type: "resume" },
  pageshow: { type: "pageshow" },
  close: { type: "close" },
  pagehide: { type: "pagehide" },
  freeze: { type: "freeze" },
  visibilityHidden: { type: "visibilityHidden" },
  tokenHeld: { type: "tokenHeld", source: "sibling" },
  tokenReleased: { type: "tokenReleased", source: "sibling" },
  tokenChanged: {
    type: "tokenChanged",
    source: "own",
    change: { previous: "A", next: "B" },
  },
  signedOut: { type: "signedOut" },
  readOwner: { type: "readOwner", epoch: file },
  ready: { type: "ready", epoch: file, role: "owner", workerId: "owner" },
  peerClosing: { type: "peerClosing" },
  lockGranted: { type: "lockGranted", epoch: file },
  storageCleared: { type: "storageCleared" },
  retryOwner: { type: "retryOwner" },
  ownerReady: { type: "ownerReady" },
  quiesceEnded: { type: "quiesceEnded" },
  epochChanged: {
    type: "epochChanged",
    epoch: file,
    schemaVersion: file.schemaVersion,
  },
  cacheCleared: { type: "cacheCleared", accountEpoch: file.accountEpoch },
  opfsQuota: { type: "opfsQuota", epochId: "v116-a1-g1" },
  memory: { type: "memory", reason: "opfs" },
  unhealthy: { type: "unhealthy", epoch: file },
  healthy: { type: "healthy", epoch: file },
  quiesce: { type: "quiesce", epoch: file },
  rotationPhase: { type: "rotationPhase", phase: "copy" },
  awaitRotation: { type: "awaitRotation", epoch: file },
  copyFail: { type: "copyFail" },
  drain: { type: "drain", exit: "closed" },
  drainDone: { type: "drainDone" },
  lockLost: { type: "lockLost" },
  purge: { type: "purge", request, token: "readable" },
  purgeLocked: { type: "purgeLocked" },
  purgeFinished: { type: "purgeFinished", result: "reboot", retry: false },
} satisfies Record<ConnectionEvent["type"], ConnectionEvent>;

test("closed absorbs every cache connection event", () => {
  for (const event of Object.values(standbyEvents))
    expect(transitionConnection(states.closed, event)).toBe(states.closed);
});

test("a warm spare ignores every event except claim and close", () => {
  for (const event of Object.values(standbyEvents)) {
    if (event.type === "claim" || event.type === "close") continue;
    expect(transitionConnection(states.warmSpare, event)).toBe(
      states.warmSpare,
    );
  }
});

test("an aborted purge cannot replace a newer waiting request", () => {
  expect(
    transitionConnection(states.purging, {
      type: "purgeFinished",
      result: "hold",
      retry: true,
    }),
  ).toMatchObject({ kind: "tokenHold", waiting: switchAccount });
});

test("the third unhealthy event falls back and a healthy response resets the count", () => {
  const event = { type: "unhealthy", epoch: file } as const;
  expect(
    transitionConnection({ ...states.owner, unhealthy: 2 }, event),
  ).toMatchObject({ kind: "memoryOnly", reason: "rotationLimit" });
  expect(
    transitionConnection(
      { ...states.owner, unhealthy: 2 },
      { type: "healthy", epoch: file },
    ).unhealthy,
  ).toBe(0);
});

test("transitionConnection is the only writer of the connection state value", async () => {
  const path = `${import.meta.dir}/worker-connection.ts`;
  const source = ts.createSourceFile(
    path,
    await Bun.file(path).text(),
    ts.ScriptTarget.Latest,
    true,
  );
  const writes: string[] = [];
  function visit(node: ts.Node) {
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
      node.left.getText(source).match(/^state(?:$|\.|\[)/)
    )
      writes.push(node.getText(source));
    ts.forEachChild(node, visit);
  }
  visit(source);
  expect(writes).toEqual(["state = transitionConnection(state, event)"]);
});

const servingStates = [
  "workerOpening",
  "owner",
  "peer",
  "rotating",
  "copying",
  "draining",
  "quiesced",
] as const;
for (const name of servingStates) {
  test(`${name} stops serving on a held token`, () => {
    expect(
      transitionConnection(states[name], {
        type: "tokenHeld",
        source: "sibling",
      }).kind,
    ).toBe("tokenHold");
  });
  test(`${name} follows a sibling principal change`, () => {
    expect(
      transitionConnection(states[name], {
        type: "tokenChanged",
        source: "sibling",
      }).kind,
    ).toBe("ownerRead");
  });
  for (const kind of ["reset", "signOut", "switch"] as const) {
    test(`${name} accepts an own ${kind} request`, () => {
      const purge = {
        kind,
        principal: kind === "signOut" ? null : kind === "switch" ? "B" : "A",
      };
      expect(
        transitionConnection(states[name], {
          type: "purge",
          request: purge,
          token: "readable",
        }),
      ).toMatchObject({ kind: "purging", request: purge });
    });
  }
}

test("a ready owner drains before following a newer generation in the same account", () => {
  const change = {
    type: "epochChanged",
    epoch: epoch(2),
    schemaVersion: 116,
  } as const;
  const next = transitionConnection(states.owner, change);
  expect(next).toMatchObject({
    kind: "draining",
    exit: "ownerRead",
    epoch: file,
  });
  expect(transitionConnection(next, { type: "drainDone" }).kind).toBe(
    "ownerRead",
  );
  expect(transitionConnection(states.peer, change).kind).toBe("ownerRead");
});

test("lock loss drains or reopens as appropriate", () => {
  expect(transitionConnection(states.draining, { type: "lockLost" }).kind).toBe(
    "cold",
  );
  expect(transitionConnection(states.owner, { type: "lockLost" }).kind).toBe(
    "workerOpening",
  );
  expect(
    transitionConnection(states.workerOpening, { type: "lockLost" }).kind,
  ).toBe("workerOpening");
});

test.each(["draining", "rotating", "copying"] as const)(
  "%s ignores a sibling's quota notice",
  (stage) => {
    expect(
      transitionConnection(states[stage], {
        type: "opfsQuota",
        epochId: "v116-a1-g1",
        posted: true,
      }),
    ).toBe(states[stage]);
  },
);

test.each(["owner", "peer", "workerOpening"] as const)(
  "%s gives a newer schema precedence over the rotation limit",
  (stage) => {
    expect(
      transitionConnection(
        { ...states[stage], unhealthy: 2 },
        { type: "unhealthy", epoch: file, schemaNewer: true },
      ),
    ).toMatchObject({ kind: "memoryOnly", reason: "schemaNewer" });
  },
);

test.each(["storageCleared", "cacheCleared", "epochChanged"] as const)(
  "ownerRead ignores %s while the lock resolves",
  (type) => {
    const events = {
      storageCleared: { type: "storageCleared" },
      cacheCleared: { type: "cacheCleared", accountEpoch: 3 },
      epochChanged: {
        type: "epochChanged",
        epoch: epoch(3),
        schemaVersion: 116,
      },
    } as const;
    expect(transitionConnection(states.ownerRead, events[type])).toBe(
      states.ownerRead,
    );
  },
);

test.each(["pagehide", "freeze"] as const)(
  "%s detaches rotation and quiesce but leaves ignored states alone",
  (type) => {
    for (const stage of [
      "rotating",
      "copying",
      "quiesced",
      "draining",
      "queued",
      "purging",
    ] as const)
      expect(transitionConnection(states[stage], { type }).kind).toBe("cold");
    for (const stage of [
      "warmSpare",
      "signedOut",
      "tokenHold",
      "memoryOnly",
    ] as const)
      expect(transitionConnection(states[stage], { type })).toBe(states[stage]);
  },
);

test.each(["ownerRead", "rotating", "purging"] as const)(
  "%s exits to the reason reported by its failed ownership operation",
  (stage) => {
    for (const reason of [
      "idbUnavailable",
      "idbBlocked",
      "ownerBusy",
      "epochStore",
      "opfs",
      "schemaNewer",
      "opfsQuota",
    ] as const) {
      const failure =
        stage === "purging"
          ? {
              type: "purgeFinished" as const,
              result: "reboot" as const,
              retry: false,
              reason,
            }
          : { type: "memory" as const, reason };
      const state =
        stage === "purging"
          ? { ...states.purging, waiting: undefined }
          : states[stage];
      expect(transitionConnection(state, failure)).toMatchObject({
        kind: "memoryOnly",
        reason,
      });
    }
  },
);

test.each(["own", "sibling"] as const)(
  "a %s token change clears account memory while preserving a locked purge",
  (source) => {
    expect(
      transitionConnection(states.purging, {
        type: "tokenChanged",
        source,
        change: { previous: null, next: "B" },
      }),
    ).toMatchObject({
      kind: "purging",
      phase: "locked",
      request,
      waiting: switchAccount,
      clearPending: true,
    });
  },
);

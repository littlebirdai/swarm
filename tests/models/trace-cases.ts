export type ModelState = Record<
  string,
  string | number | boolean | number[] | Record<string, number>
>;

type Case = readonly [
  name: string,
  config: string,
  actions: string,
  end?: ModelState,
];

export const traceCases = {
  Lease: [
    ["complete", "lease", "Claim Complete Finished"],
    [
      "give-back",
      "lease",
      "Claim GiveBack Claim GiveBack Claim GiveBack OutOfTokens",
    ],
    [
      "silent-holder",
      "lease",
      "Claim LeaseRunsOut Claim Complete",
      { item: "held" },
    ],
    ["late-renew", "lease", "Claim LeaseRunsOut Renew"],
    [
      "stale-completion",
      "lease",
      "Claim LeaseRunsOut Claim Complete Complete Finished",
      { done: 1 },
    ],
  ],
  Delivery: [
    [
      "own-retry",
      "delivery-own",
      "Claim Start Apply DaemonRestarts Apply Ack Done",
      { got: 1 },
    ],
    ["return-unstarted", "delivery-own", "Claim DaemonRestarts Requeue"],
    ["successor-unstarted", "delivery-own", "Claim HostDies Reopen Supersede"],
    [
      "successor-with-receipt",
      "delivery-own",
      "Claim Start Apply HostDies Reopen Supersede Done",
    ],
    [
      "successor-without-receipt",
      "delivery-own",
      "Claim Start HostDies Reopen Supersede",
      { st: "waiting" },
    ],
    [
      "paste-correlate",
      "delivery-paste",
      "Claim Start Apply DaemonRestarts ReportAmbiguous Correlate Done",
    ],
    [
      "paste-resend",
      "delivery-paste",
      "Claim Start Apply DaemonRestarts ReportAmbiguous SendAgain Claim Start Apply Ack Done",
      { got: 2 },
    ],
    [
      "paste-successor",
      "delivery-paste",
      "Claim Start HostDies Reopen Supersede HostDies Parked",
    ],
  ],
  OwnedSessionLifecycle: [
    [
      "startup-kill-clean-stop",
      "owned-session-lifecycle-trace-epochs",
      "ClaimStart Stop PublishReady Resume ClaimStart PublishReady",
      { epoch: 2, admission: 2, bstate: "ready", conv: "active" },
    ],
    [
      "kill-cancels-late-settle",
      "owned-session-lifecycle-trace-epochs",
      "ClaimStart PublishReady Resume StartTurn Stop LateSettle FinishStop",
      { msg: "cancelled", stopBy: "kill", pilot: "none" },
    ],
    [
      "anchor-kill-requeues-late-settle",
      "owned-session-lifecycle-trace-epochs",
      "ClaimStart PublishReady Resume StartTurn Stop LateSettle FinishStop",
      { msg: "pending", stopBy: "anchor", pilot: "none" },
    ],
    [
      "retryable-start-failure",
      "owned-session-lifecycle-trace-epochs",
      "ClaimStart StartFailed ClaimStart PublishReady",
      { bstate: "ready", epoch: 1 },
    ],
    [
      "ambiguous-start-recovers-with-proof",
      "owned-session-lifecycle-trace-epochs",
      "ClaimStart StartAmbiguous ReapOldChild Recover ClaimStart PublishReady",
      { epoch: 2, bstate: "ready", warned: false },
    ],
    [
      "orphan-needs-forced-repair",
      "owned-session-lifecycle-trace-epochs",
      "ClaimStart StartAmbiguous Recover ClaimStart PublishReady OrphanExit",
      { epoch: 2, bstate: "ready", warned: true, orphan: false },
    ],
    [
      "disposed-binding-recovers",
      "owned-session-lifecycle-trace-epochs",
      "ClaimStart PublishReady Dispose Recover ClaimStart PublishReady",
      { epoch: 2, bstate: "ready" },
    ],
    [
      "crash-waits-for-boot-reconcile",
      "owned-session-lifecycle-trace-epochs",
      "ClaimStart PublishReady DaemonCrash LeaseExpire BootReconcile FeedWake",
      { pilot: "running", leaseToken: 2, orphan: false },
    ],
    [
      "graceful-upgrade",
      "owned-session-lifecycle-trace-epochs",
      "ClaimStart PublishReady Upgrade BootReconcile FeedWake",
      { pilot: "running", leaseToken: 2 },
    ],
    [
      "idle-park-wakes-on-send",
      "owned-session-lifecycle-trace-epochs",
      "ClaimStart PublishReady Resume StartTurn EndTurn Park Resume FeedWake",
      { pilot: "running", msg: "pending" },
    ],
    [
      "memory-park-then-crash",
      "owned-session-lifecycle-trace-epochs",
      "ClaimStart PublishReady MemoryPark Resume FeedWake Crash",
      { pilot: "parked", leaseHolder: "none" },
    ],
    [
      "unconfirmed-stop-keeps-lease",
      "owned-session-lifecycle-trace-epochs",
      "ClaimStart PublishReady Stop CloseUnconfirmed ConfirmExit",
      { pilot: "none", leaseHolder: "none", proof: true },
    ],
    [
      "device-move",
      "owned-session-lifecycle-trace-epochs",
      "ClaimStart PublishReady BeginMove SourceStop CompleteMove FeedWake",
      {
        epoch: 2,
        admission: 2,
        bstate: "ready",
        moveStage: "none",
        pilot: "running",
      },
    ],
    [
      "escape-rejects-answer",
      "owned-session-lifecycle-trace-turns",
      "ClaimStart PublishReady Resume StartTurn OpenPrompt AnswerPrompt SendEscape DeliverEscape",
      { prompt: "none", turn: 0, msg: "delivered" },
    ],
    [
      "prompt-answer-applies",
      "owned-session-lifecycle-trace-turns",
      "ClaimStart PublishReady Resume StartTurn OpenPrompt AnswerPrompt ApplyAnswer EndTurn",
      { prompt: "none", turn: 0, msg: "delivered" },
    ],
    [
      "takeover-ends-with-turn",
      "owned-session-lifecycle-trace-turns",
      "ClaimStart PublishReady Resume StartTurn StartTakeover AckTakeover EndTurn",
      { takeover: "none", turn: 0, openTurn: false },
    ],
    [
      "kill-ends-takeover",
      "owned-session-lifecycle-trace-turns",
      "ClaimStart PublishReady Resume StartTurn StartTakeover Stop",
      { takeover: "none", openTurn: false, conv: "stopped", pilot: "stopping" },
    ],
    [
      "restart-replay-is-deduplicated",
      "owned-session-lifecycle-trace-restarts",
      "ClaimStart PublishReady Resume FeedRestart RestartReplay",
      { restartsDone: 1, restartReqs: 1, restartPending: false },
    ],
    [
      "restart-with-unconfirmed-close",
      "owned-session-lifecycle-trace-restarts",
      "ClaimStart PublishReady Resume RestartUnconfirmed ConfirmExit FeedWake",
      { pilot: "running", leaseToken: 2 },
    ],
    [
      "account-switch-restarts",
      "owned-session-lifecycle-trace-restarts",
      "ClaimStart PublishReady SwitchBegin SwitchEnd FeedRestart",
      { restartsDone: 1, switching: false, openedDuringSwitch: false },
    ],
    [
      "legacy-writer-changes-nothing",
      "owned-session-lifecycle-trace-epochs",
      "ClaimStart PublishReady Stop FinishStop LegacyMarkActive",
      { conv: "stopped", respawned: false },
    ],
    [
      "crash-during-start-is-adopted",
      "owned-session-lifecycle-trace-epochs",
      "ClaimStart DaemonCrash BootReconcile ClaimStart PublishReady",
      { bstate: "ready", staleStart: false },
    ],
    [
      "start-failure-after-kill-mints",
      "owned-session-lifecycle-trace-epochs",
      "ClaimStart Stop StartFailed Resume ClaimStart PublishReady",
      { epoch: 2, admission: 2, bstate: "ready" },
    ],
  ],
} satisfies Record<string, Case[]>;

export const modelOnlyActions: Record<
  keyof typeof traceCases,
  readonly string[]
> = {
  Lease: ["Finished", "OutOfTokens"],
  Delivery: ["Apply", "DaemonRestarts", "Done", "Parked"],
  OwnedSessionLifecycle: [
    "BootReconcile",
    "DaemonCrash",
    "OrphanExit",
    "ReapOldChild",
    "SwitchBegin",
  ],
};

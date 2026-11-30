---- MODULE OwnedSessionLifecycle ----
(* State x event model of one owned (fenced) session. It follows
   docs/architecture/owned-session-lifecycle.md. The server part holds the
   conversation stop state, the binding of the current epoch, the admission
   epoch, the run lease, one human message, one prompt, one takeover, the
   restart requests, the device move, boot reconciliation and the account
   switch. The daemon part holds the pilot, the local turn, the pending Escape
   and the provider processes that the daemon tracks. The host holds one
   orphan provider process that no live daemon tracks.
   Each guard is a constant. Each guard-removal configuration sets one guard
   to FALSE and names the rule that then fails. *)
EXTENDS Naturals, FiniteSets

CONSTANTS
  FeedExcludesStopped,
  InterruptChecksTurn,
  InterruptChecksFence,
  CleanStopDuringStart,
  CancelPreKillSettle,
  AnchorKeepsWork,
  CloseSeesOpenTurn,
  RecoveryNeedsProof,
  ReconcileBlocksOldChild,
  ReconcileBeforeOpen,
  MintUpdatesAdmission,
  RetargetOnMint,
  PromptsClosedOnLifecycle,
  EscapeRejectsAnswers,
  ParkOnlyIdle,
  DedupeRestart,
  UpgradeWaitsForTurn,
  ParkedSourceConfirmsMove,
  StopAbortsMove,
  OpenTakesAccountGate,
  LegacyWritersNoop,
  TakeoverEndsWithTurn,
  AdoptsOrphanStart,
  WithEscape,
  WithPrompts,
  WithTakeover,
  MaxEpoch,
  MaxTurn,
  MaxToken,
  MaxRequests

VARIABLES
  conv,               \* server: "active" | "stopped" (session_starts.execution_stopped)
  userStopped,        \* server: the last lifecycle command of the person was kill or close
  stopBy,             \* server: "none" | "kill" | "close" | "anchor"
  epoch,              \* server: head.current_epoch
  admission,          \* server: head.admission_epoch
  bstate,             \* server: execution_bindings.state of the current epoch
  proof,              \* server: disposal of older provider processes is proven
  warned,             \* server: a forced repair showed the orphan warning
  reconciled,         \* server: the current daemon boot finished boot reconciliation
  staleStart,         \* server: the starting binding belongs to an earlier daemon boot
  wake,               \* server: resume_generation is ahead of the park record
  restartPending,     \* server: restart_generation is ahead of the pilot
  restartReqs,        \* server: distinct restart request ids
  restartsDone,       \* daemon: graceful reopens done for restart requests
  leaseHolder,        \* server: "none" | "pilot" | "orphan"
  leaseToken,         \* server: fencing token of the latest lease
  moveStage,          \* server: "none" | "preparing" | "source-stopped"
  msg,                \* server: "none" | "pending" | "inflight" | "ambiguous" | "delivered" | "cancelled"
  msgEpoch,           \* server: pending_messages.execution_epoch
  msgStopBy,          \* server: lifecycle command that found the message pending or in flight
  ambCause,           \* server: "none" | "fault" | "upgrade", why the message became ambiguous
  prompt,             \* server: "none" | "open" | "answered" (edge_prompt_answers row)
  answerToken,        \* server: fencing token stamped on the prompt answer
  takeover,           \* server: claims.takeover, "none" | "pending" | "recorded"
  openTurn,           \* server: run_turn_projections.open_turn is set
  switching,          \* daemon: an account switch is in progress
  pilot,              \* daemon: "none" | "starting" | "running" | "parked" | "stopping" | "unconfirmed"
  turn,               \* daemon: 0 = idle, else the local turn id
  localTurn,          \* daemon: local turn counter of the current lease
  escTurn,            \* server: turn named by the pending Escape (0 = none)
  escToken,           \* server: fencing token named by the pending Escape
  liveProcs,          \* daemon: epochs that have a provider process the daemon tracks
  orphan,             \* host: a provider process that no live daemon tracks is alive
  respawned,          \* history: a pilot opened while the person had stopped the session
  wrongInterrupt,     \* history: an Escape interrupted a turn it did not name
  openedDuringSwitch  \* history: a provider opened during an account switch

vars == <<
  conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
  reconciled, staleStart, wake, restartPending, restartReqs,
  restartsDone, leaseHolder, leaseToken, moveStage, msg, msgEpoch,
  msgStopBy, ambCause, prompt, answerToken, takeover, openTurn,
  switching, pilot, turn, localTurn, escTurn, escToken, liveProcs,
  orphan, respawned, wrongInterrupt, openedDuringSwitch
>>

RecoverStates == {"start-ambiguous", "quarantined", "failed-final", "stopped"}
Kinds == {"gentle", "restart", "repair", "send"}
StopKinds == {"kill", "close", "anchor"}

Init ==
  /\ conv = "active"
  /\ userStopped = FALSE
  /\ stopBy = "none"
  /\ epoch = 1
  /\ admission = 1
  /\ bstate = "requested"
  /\ proof = TRUE
  /\ warned = FALSE
  /\ reconciled = TRUE
  /\ staleStart = FALSE
  /\ wake = FALSE
  /\ restartPending = FALSE
  /\ restartReqs = 0
  /\ restartsDone = 0
  /\ leaseHolder = "none"
  /\ leaseToken = 0
  /\ moveStage = "none"
  /\ msg = "none"
  /\ msgEpoch = 1
  /\ msgStopBy = "none"
  /\ ambCause = "none"
  /\ prompt = "none"
  /\ answerToken = 0
  /\ takeover = "none"
  /\ openTurn = FALSE
  /\ switching = FALSE
  /\ pilot = "none"
  /\ turn = 0
  /\ localTurn = 0
  /\ escTurn = 0
  /\ escToken = 0
  /\ liveProcs = {}
  /\ orphan = FALSE
  /\ respawned = FALSE
  /\ wrongInterrupt = FALSE
  /\ openedDuringSwitch = FALSE

FeedOffered == FeedExcludesStopped => conv = "active"
OpenAllowed ==
  /\ OpenTakesAccountGate => ~switching
  /\ ReconcileBeforeOpen => reconciled
NoOtherLocalChild == ReconcileBlocksOldChild => liveProcs = {}
NextAdmission == IF MintUpdatesAdmission THEN epoch + 1 ELSE admission
RetargetedEpoch ==
  IF RetargetOnMint /\ msg = "pending" /\ msgEpoch = epoch
    THEN epoch + 1
    ELSE msgEpoch
ClosedPrompt == IF PromptsClosedOnLifecycle THEN "none" ELSE prompt
Idle == turn = 0 /\ prompt = "none" /\ msg # "inflight" /\ moveStage = "none"

\* claimExecutionStartInDb: requested or retryable failure -> starting. A
\* reconciled newer boot also takes over a starting binding whose daemon lost
\* the operation id.
ClaimStart ==
  /\ FeedOffered
  /\ \/ bstate \in {"requested", "failed-retryable"}
     \/ AdoptsOrphanStart /\ bstate = "starting" /\ staleStart
  /\ pilot = "none"
  /\ moveStage = "none"
  /\ OpenAllowed
  /\ NoOtherLocalChild
  /\ bstate' = "starting"
  /\ staleStart' = FALSE
  /\ pilot' = "starting"
  /\ liveProcs' = liveProcs \cup {epoch}
  /\ respawned' = (respawned \/ userStopped)
  /\ openedDuringSwitch' = (openedDuringSwitch \/ switching)
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, proof, warned,
       reconciled, wake, restartPending, restartReqs, restartsDone,
       leaseHolder, leaseToken, moveStage, msg, msgEpoch, msgStopBy,
       ambCause, prompt, answerToken, takeover, openTurn, switching, turn,
       localTurn, escTurn, escToken, orphan, wrongInterrupt
     >>

\* publishReadyBindingInDb: ready, or a clean stop that mints epoch + 1 (L2).
PublishReady ==
  /\ pilot = "starting"
  /\ bstate = "starting"
  /\ IF FeedOffered
       THEN /\ leaseToken < MaxToken
            /\ bstate' = "ready"
            /\ pilot' = "running"
            /\ leaseHolder' = "pilot"
            /\ leaseToken' = leaseToken + 1
            /\ localTurn' = 0
            /\ wake' = FALSE
            /\ restartPending' = FALSE
            /\ UNCHANGED <<epoch, admission, msg, msgEpoch, liveProcs, proof>>
       ELSE /\ epoch < MaxEpoch
            /\ pilot' = "none"
            /\ liveProcs' = liveProcs \ {epoch}
            /\ proof' = TRUE
            /\ IF CleanStopDuringStart
                 THEN /\ epoch' = epoch + 1
                      /\ admission' = NextAdmission
                      /\ bstate' = "requested"
                      /\ IF msg = "pending" /\ msgEpoch = epoch /\ stopBy = "kill"
                           THEN /\ msg' = "cancelled"
                                /\ UNCHANGED msgEpoch
                           ELSE /\ msgEpoch' = RetargetedEpoch
                                /\ UNCHANGED msg
                 ELSE UNCHANGED <<epoch, admission, bstate, msg, msgEpoch>>
            /\ UNCHANGED <<leaseHolder, leaseToken, localTurn, wake, restartPending>>
  /\ UNCHANGED <<
       conv, userStopped, stopBy, warned, reconciled, staleStart,
       restartReqs, restartsDone, moveStage, msgStopBy, ambCause, prompt,
       answerToken, takeover, openTurn, switching, turn, escTurn, escToken,
       orphan, respawned, wrongInterrupt, openedDuringSwitch
     >>

\* publishStartOutcomeInDb: failure before effect. The child is gone. On a
\* stopped session it takes the clean stop of publish ready and mints epoch + 1.
StartFailed ==
  /\ pilot = "starting"
  /\ bstate = "starting"
  /\ pilot' = "none"
  /\ liveProcs' = liveProcs \ {epoch}
  /\ proof' = TRUE
  /\ IF conv = "stopped" /\ CleanStopDuringStart
       THEN /\ epoch < MaxEpoch
            /\ epoch' = epoch + 1
            /\ admission' = NextAdmission
            /\ bstate' = "requested"
            /\ IF msg = "pending" /\ msgEpoch = epoch /\ stopBy = "kill"
                 THEN /\ msg' = "cancelled"
                      /\ UNCHANGED msgEpoch
                 ELSE /\ msgEpoch' = RetargetedEpoch
                      /\ UNCHANGED msg
       ELSE /\ bstate' \in {"failed-retryable", "failed-final"}
            /\ UNCHANGED <<epoch, admission, msg, msgEpoch>>
  /\ UNCHANGED <<
       conv, userStopped, stopBy, warned, reconciled, staleStart, wake,
       restartPending, restartReqs, restartsDone, leaseHolder, leaseToken,
       moveStage, msgStopBy, ambCause, prompt, answerToken, takeover,
       openTurn, switching, turn, localTurn, escTurn, escToken, orphan,
       respawned, wrongInterrupt, openedDuringSwitch
     >>

\* publishStartOutcomeInDb: ambiguous start. The child stays tracked or
\* escapes the daemon as an orphan.
StartAmbiguous ==
  /\ pilot = "starting"
  /\ bstate = "starting"
  /\ bstate' = "start-ambiguous"
  /\ pilot' = "none"
  /\ proof' = FALSE
  /\ \/ UNCHANGED <<liveProcs, orphan>>
     \/ /\ liveProcs' = liveProcs \ {epoch}
        /\ orphan' = TRUE
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, warned, reconciled,
       staleStart, wake, restartPending, restartReqs, restartsDone,
       leaseHolder, leaseToken, moveStage, msg, msgEpoch, msgStopBy,
       ambCause, prompt, answerToken, takeover, openTurn, switching, turn,
       localTurn, escTurn, escToken, respawned, wrongInterrupt,
       openedDuringSwitch
     >>

\* publishRuntimeDispositionInDb after ready: quarantined with an unconfirmed
\* child, or stopped with a confirmed one.
Dispose ==
  /\ pilot = "running"
  /\ bstate = "ready"
  /\ moveStage = "none"
  /\ msg # "inflight"
  /\ \/ /\ bstate' = "quarantined"
        /\ proof' = FALSE
        /\ UNCHANGED liveProcs
     \/ /\ bstate' = "stopped"
        /\ proof' = TRUE
        /\ liveProcs' = liveProcs \ {epoch}
  /\ pilot' = "none"
  /\ leaseHolder' = "none"
  /\ turn' = 0
  /\ prompt' = ClosedPrompt
  /\ takeover' = "none"
  /\ openTurn' = FALSE
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, warned, reconciled,
       staleStart, wake, restartPending, restartReqs, restartsDone,
       leaseToken, moveStage, msg, msgEpoch, msgStopBy, ambCause,
       answerToken, switching, localTurn, escTurn, escToken, orphan,
       respawned, wrongInterrupt, openedDuringSwitch
     >>

\* reconcileWork closes a tracked child that no live pilot owns (stop ladder)
\* and reports the local stop proof.
ReapOldChild ==
  /\ \E e \in liveProcs :
       /\ ~(pilot \in {"starting", "running", "stopping", "unconfirmed"} /\ e = epoch)
       /\ liveProcs' = liveProcs \ {e}
  /\ proof' = TRUE
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, warned,
       reconciled, staleStart, wake, restartPending, restartReqs,
       restartsDone, leaseHolder, leaseToken, moveStage, msg, msgEpoch,
       msgStopBy, ambCause, prompt, answerToken, takeover, openTurn,
       switching, pilot, turn, localTurn, escTurn, escToken, orphan,
       respawned, wrongInterrupt, openedDuringSwitch
     >>

\* requestOwnedResume / enqueuePendingMessage on a binding that needs epoch + 1.
\* Automatic recovery needs proof. An explicit repair can force epoch + 1 and
\* shows the orphan warning.
Recover(kind) ==
  /\ bstate \in RecoverStates
  /\ epoch < MaxEpoch
  /\ moveStage = "none"
  /\ RecoveryNeedsProof => (proof \/ kind = "repair")
  /\ epoch' = epoch + 1
  /\ admission' = NextAdmission
  /\ bstate' = "requested"
  /\ warned' = (warned \/ (kind = "repair" /\ ~proof))
  /\ conv' = "active"
  /\ userStopped' = FALSE
  /\ stopBy' = "none"
  /\ IF kind = "send" /\ msg \in {"none", "delivered", "cancelled"}
       THEN /\ msg' = "pending"
            /\ msgEpoch' = NextAdmission
            /\ msgStopBy' = "none"
            /\ ambCause' = "none"
       ELSE /\ msgEpoch' = RetargetedEpoch
            /\ UNCHANGED <<msg, msgStopBy, ambCause>>
  /\ UNCHANGED <<
       proof, reconciled, staleStart, wake, restartPending, restartReqs,
       restartsDone, leaseHolder, leaseToken, moveStage, prompt, answerToken,
       takeover, openTurn, switching, pilot, turn, localTurn, escTurn,
       escToken, liveProcs, orphan, respawned, wrongInterrupt,
       openedDuringSwitch
     >>

\* requestOwnedResume / enqueuePendingMessage on any other binding.
Resume(kind) ==
  /\ bstate \notin RecoverStates
  /\ kind \in {"restart", "repair"} => restartReqs < MaxRequests
  /\ restartReqs' = IF kind \in {"restart", "repair"} THEN restartReqs + 1 ELSE restartReqs
  /\ conv' = "active"
  /\ userStopped' = FALSE
  /\ stopBy' = "none"
  /\ wake' = (wake \/ (bstate = "ready" /\ moveStage = "none"))
  /\ restartPending' =
       (restartPending \/ (kind \in {"restart", "repair"} /\ bstate = "ready" /\ moveStage = "none"))
  /\ IF kind = "send" /\ msg \in {"none", "delivered", "cancelled"}
       THEN /\ msg' = "pending"
            /\ msgEpoch' = admission
            /\ msgStopBy' = "none"
            /\ ambCause' = "none"
       ELSE UNCHANGED <<msg, msgEpoch, msgStopBy, ambCause>>
  /\ UNCHANGED <<
       epoch, admission, bstate, proof, warned, reconciled, staleStart,
       restartsDone, leaseHolder, leaseToken, moveStage, prompt, answerToken,
       takeover, openTurn, switching, pilot, turn, localTurn, escTurn,
       escToken, liveProcs, orphan, respawned, wrongInterrupt,
       openedDuringSwitch
     >>

\* The outbox retries restartSession or repairSession with the same request id.
\* With deduplication the replay changes nothing.
RestartReplay ==
  /\ restartReqs > 0
  /\ bstate = "ready"
  /\ restartPending' = IF DedupeRestart THEN restartPending ELSE TRUE
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       reconciled, staleStart, wake, restartReqs, restartsDone, leaseHolder,
       leaseToken, moveStage, msg, msgEpoch, msgStopBy, ambCause, prompt,
       answerToken, takeover, openTurn, switching, pilot, turn, localTurn,
       escTurn, escToken, liveProcs, orphan, respawned, wrongInterrupt,
       openedDuringSwitch
     >>

\* The work feed wakes the pilot of a ready binding with a new lease.
FeedWake ==
  /\ FeedOffered
  /\ bstate = "ready"
  /\ moveStage = "none"
  /\ leaseHolder = "none"
  /\ leaseToken < MaxToken
  /\ \/ pilot = "none"
     \/ pilot = "parked" /\ (wake \/ msg = "pending")
  /\ OpenAllowed
  /\ NoOtherLocalChild
  /\ pilot' = "running"
  /\ leaseHolder' = "pilot"
  /\ leaseToken' = leaseToken + 1
  /\ localTurn' = 0
  /\ wake' = FALSE
  /\ restartPending' = FALSE
  /\ liveProcs' = liveProcs \cup {epoch}
  /\ respawned' = (respawned \/ userStopped)
  /\ openedDuringSwitch' = (openedDuringSwitch \/ switching)
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       reconciled, staleStart, restartReqs, restartsDone, moveStage, msg,
       msgEpoch, msgStopBy, ambCause, prompt, answerToken, takeover,
       openTurn, switching, turn, escTurn, escToken, orphan, wrongInterrupt
     >>

\* Restart or repair drains the current delivery step and reopens a running
\* pilot under a new lease. Prompts and the takeover of the old lease end.
FeedRestart ==
  /\ FeedOffered
  /\ pilot = "running"
  /\ restartPending
  /\ leaseToken < MaxToken
  /\ restartsDone <= MaxRequests
  /\ OpenAllowed
  /\ leaseToken' = leaseToken + 1
  /\ restartPending' = FALSE
  /\ restartsDone' = restartsDone + 1
  /\ turn' = 0
  /\ localTurn' = 0
  /\ IF msg = "inflight"
       THEN \/ msg' = "delivered" /\ UNCHANGED ambCause
            \/ msg' = "ambiguous" /\ ambCause' = "fault"
       ELSE UNCHANGED <<msg, ambCause>>
  /\ prompt' = ClosedPrompt
  /\ takeover' = "none"
  /\ openTurn' = FALSE
  /\ openedDuringSwitch' = (openedDuringSwitch \/ switching)
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       reconciled, staleStart, wake, restartReqs, leaseHolder, moveStage,
       msgEpoch, msgStopBy, answerToken, switching, pilot, escTurn, escToken,
       liveProcs, orphan, respawned, wrongInterrupt
     >>

\* A restart whose close is not confirmed: the pilot stays on the stop ladder
\* with its lease, and the reopen waits for the exit.
RestartUnconfirmed ==
  /\ FeedOffered
  /\ pilot = "running"
  /\ restartPending
  /\ pilot' = "unconfirmed"
  /\ restartPending' = FALSE
  /\ turn' = 0
  /\ IF msg = "inflight"
       THEN \/ msg' = "delivered" /\ UNCHANGED ambCause
            \/ msg' = "ambiguous" /\ ambCause' = "fault"
       ELSE UNCHANGED <<msg, ambCause>>
  /\ prompt' = ClosedPrompt
  /\ takeover' = "none"
  /\ openTurn' = FALSE
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       reconciled, staleStart, wake, restartReqs, restartsDone, leaseHolder,
       leaseToken, moveStage, msgEpoch, msgStopBy, answerToken, switching,
       localTurn, escTurn, escToken, liveProcs, orphan, respawned,
       wrongInterrupt, openedDuringSwitch
     >>

\* The pilot claims the pending message and starts a turn.
StartTurn ==
  /\ pilot = "running"
  /\ conv = "active"
  /\ moveStage = "none"
  /\ turn = 0
  /\ msg = "pending"
  /\ msgEpoch = epoch
  /\ localTurn < MaxTurn
  /\ turn' = localTurn + 1
  /\ openTurn' = TRUE
  /\ localTurn' = localTurn + 1
  /\ msg' = "inflight"
  /\ msgStopBy' = "none"
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       reconciled, staleStart, wake, restartPending, restartReqs,
       restartsDone, leaseHolder, leaseToken, moveStage, msgEpoch, ambCause,
       prompt, answerToken, takeover, switching, pilot, escTurn, escToken,
       liveProcs, orphan, respawned, wrongInterrupt, openedDuringSwitch
     >>

\* turn.ended. The open turn and its takeover end (L17).
EndTurn ==
  /\ pilot = "running"
  /\ turn > 0
  /\ prompt = "none"
  /\ turn' = 0
  /\ openTurn' = FALSE
  /\ msg' = IF msg = "inflight" THEN "delivered" ELSE msg
  /\ takeover' = IF TakeoverEndsWithTurn THEN "none" ELSE takeover
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       reconciled, staleStart, wake, restartPending, restartReqs,
       restartsDone, leaseHolder, leaseToken, moveStage, msgEpoch, msgStopBy,
       ambCause, prompt, answerToken, switching, pilot, localTurn, escTurn,
       escToken, liveProcs, orphan, respawned, wrongInterrupt,
       openedDuringSwitch
     >>

\* The provider asks a permission or question in the turn.
OpenPrompt ==
  /\ WithPrompts
  /\ pilot = "running"
  /\ turn > 0
  /\ openTurn
  /\ prompt = "none"
  /\ prompt' = "open"
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       reconciled, staleStart, wake, restartPending, restartReqs,
       restartsDone, leaseHolder, leaseToken, moveStage, msg, msgEpoch,
       msgStopBy, ambCause, answerToken, takeover, openTurn, switching,
       pilot, turn, localTurn, escTurn, escToken, liveProcs, orphan,
       respawned, wrongInterrupt, openedDuringSwitch
     >>

\* queuePromptAnswer stores the answer with the live lease token.
AnswerPrompt ==
  /\ prompt = "open"
  /\ prompt' = "answered"
  /\ answerToken' = leaseToken
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       reconciled, staleStart, wake, restartPending, restartReqs,
       restartsDone, leaseHolder, leaseToken, moveStage, msg, msgEpoch,
       msgStopBy, ambCause, takeover, openTurn, switching, pilot, turn,
       localTurn, escTurn, escToken, liveProcs, orphan, respawned,
       wrongInterrupt, openedDuringSwitch
     >>

\* The prompt pump applies the answer to the provider.
ApplyAnswer ==
  /\ prompt = "answered"
  /\ pilot = "running"
  /\ turn > 0
  /\ answerToken = leaseToken
  /\ prompt' = "none"
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       reconciled, staleStart, wake, restartPending, restartReqs,
       restartsDone, leaseHolder, leaseToken, moveStage, msg, msgEpoch,
       msgStopBy, ambCause, answerToken, takeover, openTurn, switching,
       pilot, turn, localTurn, escTurn, escToken, liveProcs, orphan,
       respawned, wrongInterrupt, openedDuringSwitch
     >>

\* takeOverSteer records a pending takeover for the open turn.
StartTakeover ==
  /\ WithTakeover
  /\ turn > 0
  /\ openTurn
  /\ takeover = "none"
  /\ takeover' = "pending"
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       reconciled, staleStart, wake, restartPending, restartReqs,
       restartsDone, leaseHolder, leaseToken, moveStage, msg, msgEpoch,
       msgStopBy, ambCause, prompt, answerToken, openTurn, switching, pilot,
       turn, localTurn, escTurn, escToken, liveProcs, orphan, respawned,
       wrongInterrupt, openedDuringSwitch
     >>

\* takeoverAck records the takeover for the live turn; it stays recorded
\* until the turn ends.
AckTakeover ==
  /\ takeover = "pending"
  /\ pilot = "running"
  /\ turn > 0
  /\ takeover' = "recorded"
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       reconciled, staleStart, wake, restartPending, restartReqs,
       restartsDone, leaseHolder, leaseToken, moveStage, msg, msgEpoch,
       msgStopBy, ambCause, prompt, answerToken, openTurn, switching, pilot,
       turn, localTurn, escTurn, escToken, liveProcs, orphan, respawned,
       wrongInterrupt, openedDuringSwitch
     >>

\* sendEscapeToSession stamps the open turn and the lease fencing token.
SendEscape ==
  /\ WithEscape
  /\ turn > 0
  /\ openTurn
  /\ escTurn = 0
  /\ escTurn' = turn
  /\ escToken' = leaseToken
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       reconciled, staleStart, wake, restartPending, restartReqs,
       restartsDone, leaseHolder, leaseToken, moveStage, msg, msgEpoch,
       msgStopBy, ambCause, prompt, answerToken, takeover, openTurn,
       switching, pilot, turn, localTurn, liveProcs, orphan, respawned,
       wrongInterrupt, openedDuringSwitch
     >>

\* The daemon delivers Escape. turn.ended settles the turn's card as cancelled and
\* finishes a pending answer for the turn (L15).
DeliverEscape ==
  /\ escTurn > 0
  /\ escTurn' = 0
  /\ escToken' = 0
  /\ LET turnMatches == (~InterruptChecksTurn) \/ (turn = escTurn)
         fenceMatches == (~InterruptChecksFence) \/ (leaseToken = escToken)
         sameTurn == (turn = escTurn) /\ (leaseToken = escToken)
     IN IF pilot = "running" /\ turn > 0 /\ turnMatches /\ fenceMatches
          THEN /\ turn' = 0
               /\ openTurn' = FALSE
               /\ msg' = IF msg = "inflight" THEN "delivered" ELSE msg
               /\ prompt' =
                    IF EscapeRejectsAnswers \/ prompt = "open" THEN "none" ELSE prompt
               /\ takeover' = IF TakeoverEndsWithTurn THEN "none" ELSE takeover
               /\ wrongInterrupt' = (wrongInterrupt \/ ~sameTurn)
          ELSE UNCHANGED <<turn, openTurn, msg, prompt, takeover, wrongInterrupt>>
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       reconciled, staleStart, wake, restartPending, restartReqs,
       restartsDone, leaseHolder, leaseToken, moveStage, msgEpoch, msgStopBy,
       ambCause, answerToken, switching, pilot, localTurn, liveProcs, orphan,
       respawned, openedDuringSwitch
     >>

\* Idle close: the pilot parks cleanly.
Park ==
  /\ pilot = "running"
  /\ Idle

  /\ pilot' = "parked"
  /\ leaseHolder' = "none"
  /\ liveProcs' = liveProcs \ {epoch}
  /\ turn' = 0
  /\ localTurn' = 0
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       reconciled, staleStart, wake, restartPending, restartReqs,
       restartsDone, leaseToken, moveStage, msg, msgEpoch, msgStopBy,
       ambCause, prompt, answerToken, takeover, openTurn, switching, escTurn,
       escToken, orphan, respawned, wrongInterrupt, openedDuringSwitch
     >>

\* Memory pressure parks an owned pilot (L5). The pass assumes it is idle.
MemoryPark ==
  /\ pilot = "running"
  /\ ParkOnlyIdle => Idle

  /\ pilot' = "parked"
  /\ leaseHolder' = "none"
  /\ liveProcs' = liveProcs \ {epoch}
  /\ turn' = 0
  /\ localTurn' = 0
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       reconciled, staleStart, wake, restartPending, restartReqs,
       restartsDone, leaseToken, moveStage, msg, msgEpoch, msgStopBy,
       ambCause, prompt, answerToken, takeover, openTurn, switching, escTurn,
       escToken, orphan, respawned, wrongInterrupt, openedDuringSwitch
     >>

\* Provider crash or lease loss.
Crash ==
  /\ pilot = "running"
  /\ pilot' = "parked"
  /\ leaseHolder' = "none"
  /\ liveProcs' = liveProcs \ {epoch}
  /\ turn' = 0
  /\ localTurn' = 0
  /\ IF msg = "inflight"
       THEN msg' = "ambiguous" /\ ambCause' = "fault"
       ELSE UNCHANGED <<msg, ambCause>>
  /\ prompt' = ClosedPrompt
  /\ takeover' = "none"
  /\ openTurn' = FALSE
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       reconciled, staleStart, wake, restartPending, restartReqs,
       restartsDone, leaseToken, moveStage, msgEpoch, msgStopBy, answerToken,
       switching, escTurn, escToken, orphan, respawned, wrongInterrupt,
       openedDuringSwitch
     >>

\* killConversation, a close that stops, or a kill of a persistent anchor.
\* A kill cancels queued work; an anchor kill keeps it (L3). A web close with a
\* turn, a prompt or queued work is a stash, so only an idle close stops.
\* Every stop closes the prompt, ends the takeover and aborts a device move.
Stop(kind) ==
  /\ conv = "active"
  /\ (kind = "close" /\ CloseSeesOpenTurn) =>
       (turn = 0 /\ prompt = "none" /\ msg \notin {"pending", "inflight"})
  /\ conv' = "stopped"
  /\ userStopped' = TRUE
  /\ stopBy' = kind
  /\ msg' = IF msg = "pending" /\ kind = "kill" THEN "cancelled" ELSE msg
  /\ msgStopBy' = IF msg \in {"pending", "inflight"} THEN kind ELSE msgStopBy
  /\ prompt' = ClosedPrompt
  /\ takeover' = "none"
  /\ openTurn' = (openTurn /\ ~PromptsClosedOnLifecycle)
  /\ moveStage' = IF StopAbortsMove THEN "none" ELSE moveStage
  /\ pilot' = CASE pilot = "running" -> "stopping"
                [] pilot = "parked" -> "none"
                [] OTHER -> pilot
  /\ wake' = FALSE
  /\ restartPending' = FALSE
  /\ UNCHANGED <<
       epoch, admission, bstate, proof, warned, reconciled, staleStart,
       restartReqs, restartsDone, leaseHolder, leaseToken, msgEpoch,
       ambCause, answerToken, switching, turn, localTurn, escTurn, escToken,
       liveProcs, orphan, respawned, wrongInterrupt, openedDuringSwitch
     >>

\* markSessionActive from a transcript or watchdog path (L7). For an owned
\* session it changes nothing.
LegacyMarkActive ==
  /\ conv = "stopped"
  /\ conv' = IF LegacyWritersNoop THEN conv ELSE "active"
  /\ UNCHANGED <<
       userStopped, stopBy, epoch, admission, bstate, proof, warned,
       reconciled, staleStart, wake, restartPending, restartReqs,
       restartsDone, leaseHolder, leaseToken, moveStage, msg, msgEpoch,
       msgStopBy, ambCause, prompt, answerToken, takeover, openTurn,
       switching, pilot, turn, localTurn, escTurn, escToken, liveProcs,
       orphan, respawned, wrongInterrupt, openedDuringSwitch
     >>

\* A retryable or proven-no-effect settle of a delivery that a stop found
\* in flight. A kill cancels by kill generation. Any other stop requeues (L3).
LateSettle ==
  /\ msg = "inflight"
  /\ msgStopBy # "none"
  /\ msg' \in {
       "delivered",
       IF msgStopBy = "kill"
         THEN (IF CancelPreKillSettle THEN "cancelled" ELSE "pending")
         ELSE (IF AnchorKeepsWork THEN "pending" ELSE "cancelled")
     }
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       reconciled, staleStart, wake, restartPending, restartReqs,
       restartsDone, leaseHolder, leaseToken, moveStage, msgEpoch, msgStopBy,
       ambCause, prompt, answerToken, takeover, openTurn, switching, pilot,
       turn, localTurn, escTurn, escToken, liveProcs, orphan, respawned,
       wrongInterrupt, openedDuringSwitch
     >>

\* The stopping pilot settles its delivery, closes the child, and releases the
\* lease while the conversation is stopped.
FinishStop ==
  /\ pilot = "stopping"
  /\ msg # "inflight"
  /\ pilot' = "none"
  /\ leaseHolder' = "none"
  /\ liveProcs' = liveProcs \ {epoch}
  /\ proof' = TRUE
  /\ turn' = 0
  /\ takeover' = "none"
  /\ openTurn' = FALSE
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, warned,
       reconciled, staleStart, wake, restartPending, restartReqs,
       restartsDone, leaseToken, moveStage, msg, msgEpoch, msgStopBy,
       ambCause, prompt, answerToken, switching, localTurn, escTurn,
       escToken, orphan, respawned, wrongInterrupt, openedDuringSwitch
     >>

\* The stop ladder cannot confirm the exit yet (unconfirmed or stuck). The
\* pilot keeps renewing the lease, so the lease never lapses here.
CloseUnconfirmed ==
  /\ pilot = "stopping"
  /\ msg # "inflight"
  /\ pilot' = "unconfirmed"
  /\ turn' = 0
  /\ takeover' = "none"
  /\ openTurn' = FALSE
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       reconciled, staleStart, wake, restartPending, restartReqs,
       restartsDone, leaseHolder, leaseToken, moveStage, msg, msgEpoch,
       msgStopBy, ambCause, prompt, answerToken, switching, localTurn,
       escTurn, escToken, liveProcs, orphan, respawned, wrongInterrupt,
       openedDuringSwitch
     >>

\* A later rung of the stop ladder confirms the exit and releases the lease.
ConfirmExit ==
  /\ pilot = "unconfirmed"
  /\ pilot' = "none"
  /\ leaseHolder' = "none"
  /\ liveProcs' = liveProcs \ {epoch}
  /\ proof' = TRUE
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, warned,
       reconciled, staleStart, wake, restartPending, restartReqs,
       restartsDone, leaseToken, moveStage, msg, msgEpoch, msgStopBy,
       ambCause, prompt, answerToken, takeover, openTurn, switching, turn,
       localTurn, escTurn, escToken, orphan, respawned, wrongInterrupt,
       openedDuringSwitch
     >>

\* A graceful daemon exit for a build-id upgrade or SIGTERM (L4). It closes
\* every tracked child, settles the drain and releases the lease. An automatic
\* upgrade waits for the turn to end.
Upgrade ==
  /\ pilot # "none" \/ liveProcs # {}
  /\ UpgradeWaitsForTurn => (turn = 0 /\ msg # "inflight")

  /\ pilot' = "none"
  /\ turn' = 0
  /\ localTurn' = 0
  /\ liveProcs' = {}
  /\ prompt' = "none"
  /\ takeover' = "none"
  /\ openTurn' = FALSE
  /\ reconciled' = FALSE
  /\ staleStart' = (bstate = "starting")

  /\ leaseHolder' = "none"
  /\ proof' = TRUE
  /\ IF msg = "inflight"
       THEN msg' = "ambiguous" /\ ambCause' = "upgrade"
       ELSE UNCHANGED <<msg, ambCause>>
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, warned, wake,
       restartPending, restartReqs, restartsDone, leaseToken, moveStage,
       msgEpoch, msgStopBy, answerToken, switching, escTurn, escToken,
       orphan, respawned, wrongInterrupt, openedDuringSwitch
     >>

\* The daemon dies. Detached provider children survive as an orphan, and the
\* old lease lapses later. A new boot id is not a disposal proof (L1).
DaemonCrash ==
  /\ pilot # "none" \/ liveProcs # {}

  /\ pilot' = "none"
  /\ turn' = 0
  /\ localTurn' = 0
  /\ liveProcs' = {}
  /\ prompt' = "none"
  /\ takeover' = "none"
  /\ openTurn' = FALSE
  /\ reconciled' = FALSE
  /\ staleStart' = (bstate = "starting")

  /\ leaseHolder' = IF leaseHolder = "pilot" THEN "orphan" ELSE leaseHolder
  /\ orphan' = (orphan \/ liveProcs # {})
  /\ proof' = (proof /\ liveProcs = {})
  /\ IF msg = "inflight"
       THEN msg' = "ambiguous" /\ ambCause' = "fault"
       ELSE UNCHANGED <<msg, ambCause>>
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, warned, wake,
       restartPending, restartReqs, restartsDone, leaseToken, moveStage,
       msgEpoch, msgStopBy, answerToken, switching, escTurn, escToken,
       respawned, wrongInterrupt, openedDuringSwitch
     >>

\* The new boot finds every surviving owned child of the device, stops it
\* through the stop ladder, and marks the boot row reconciled. This is the
\* disposal proof of L1.
BootReconcile ==
  /\ ~reconciled
  /\ reconciled' = TRUE
  /\ orphan' = FALSE
  /\ proof' = TRUE
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, warned,
       staleStart, wake, restartPending, restartReqs, restartsDone,
       leaseHolder, leaseToken, moveStage, msg, msgEpoch, msgStopBy,
       ambCause, prompt, answerToken, takeover, openTurn, switching, pilot,
       turn, localTurn, escTurn, escToken, liveProcs, respawned,
       wrongInterrupt, openedDuringSwitch
     >>

\* The lease of a dead daemon lapses.
LeaseExpire ==
  /\ leaseHolder = "orphan"
  /\ leaseHolder' = "none"
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       reconciled, staleStart, wake, restartPending, restartReqs,
       restartsDone, leaseToken, moveStage, msg, msgEpoch, msgStopBy,
       ambCause, prompt, answerToken, takeover, openTurn, switching, pilot,
       turn, localTurn, escTurn, escToken, liveProcs, orphan, respawned,
       wrongInterrupt, openedDuringSwitch
     >>

\* An orphan provider process exits by itself.
OrphanExit ==
  /\ orphan
  /\ orphan' = FALSE
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       reconciled, staleStart, wake, restartPending, restartReqs,
       restartsDone, leaseHolder, leaseToken, moveStage, msg, msgEpoch,
       msgStopBy, ambCause, prompt, answerToken, takeover, openTurn,
       switching, pilot, turn, localTurn, escTurn, escToken, liveProcs,
       respawned, wrongInterrupt, openedDuringSwitch
     >>

\* recordDeviceMove on a ready binding.
BeginMove ==
  /\ conv = "active"
  /\ bstate = "ready"
  /\ moveStage = "none"
  /\ epoch < MaxEpoch
  /\ moveStage' = "preparing"
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       reconciled, staleStart, wake, restartPending, restartReqs,
       restartsDone, leaseHolder, leaseToken, msg, msgEpoch, msgStopBy,
       ambCause, prompt, answerToken, takeover, openTurn, switching, pilot,
       turn, localTurn, escTurn, escToken, liveProcs, orphan, respawned,
       wrongInterrupt, openedDuringSwitch
     >>

\* The source stops once idle. A parked or closed source confirms without a
\* lease.
SourceStop ==
  /\ moveStage = "preparing"
  /\ \/ /\ pilot = "running"
        /\ turn = 0
        /\ prompt = "none"
        /\ msg # "inflight"
     \/ /\ pilot \in {"parked", "none"}
        /\ ParkedSourceConfirmsMove
  /\ moveStage' = "source-stopped"
  /\ pilot' = "none"
  /\ leaseHolder' = IF pilot = "running" THEN "none" ELSE leaseHolder
  /\ liveProcs' = liveProcs \ {epoch}
  /\ localTurn' = 0
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       reconciled, staleStart, wake, restartPending, restartReqs,
       restartsDone, leaseToken, msg, msgEpoch, msgStopBy, ambCause, prompt,
       answerToken, takeover, openTurn, switching, turn, escTurn, escToken,
       orphan, respawned, wrongInterrupt, openedDuringSwitch
     >>

\* activateRecordedDeviceMove switches to the destination epoch once its binding
\* is ready (pending_epoch) and retargets unstarted rows.
CompleteMove ==
  /\ moveStage = "source-stopped"
  /\ leaseHolder = "none"
  /\ moveStage' = "none"
  /\ epoch' = epoch + 1
  /\ admission' = NextAdmission
  /\ bstate' = "ready"
  /\ msgEpoch' = RetargetedEpoch
  /\ UNCHANGED <<
       conv, userStopped, stopBy, proof, warned, reconciled, staleStart,
       wake, restartPending, restartReqs, restartsDone, leaseHolder,
       leaseToken, msg, msgStopBy, ambCause, prompt, answerToken, takeover,
       openTurn, switching, pilot, turn, localTurn, escTurn, escToken,
       liveProcs, orphan, respawned, wrongInterrupt, openedDuringSwitch
     >>

\* switch_account starts and holds the account gate.
SwitchBegin ==
  /\ ~switching
  /\ restartReqs < MaxRequests
  /\ switching' = TRUE
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       reconciled, staleStart, wake, restartPending, restartReqs,
       restartsDone, leaseHolder, leaseToken, moveStage, msg, msgEpoch,
       msgStopBy, ambCause, prompt, answerToken, takeover, openTurn, pilot,
       turn, localTurn, escTurn, escToken, liveProcs, orphan, respawned,
       wrongInterrupt, openedDuringSwitch
     >>

\* switch_account ends with requestOwnedResume({ restart: true }) (L10).
SwitchEnd ==
  /\ switching
  /\ switching' = FALSE
  /\ restartReqs' = restartReqs + 1
  /\ restartPending' = (restartPending \/ (bstate = "ready" /\ moveStage = "none" /\ conv = "active"))
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       reconciled, staleStart, wake, restartsDone, leaseHolder, leaseToken,
       moveStage, msg, msgEpoch, msgStopBy, ambCause, prompt, answerToken,
       takeover, openTurn, pilot, turn, localTurn, escTurn, escToken,
       liveProcs, orphan, respawned, wrongInterrupt, openedDuringSwitch
     >>

Next ==
  \/ ClaimStart
  \/ PublishReady
  \/ StartFailed
  \/ StartAmbiguous
  \/ Dispose
  \/ ReapOldChild
  \/ \E kind \in Kinds : Recover(kind)
  \/ \E kind \in Kinds : Resume(kind)
  \/ RestartReplay
  \/ FeedWake
  \/ FeedRestart
  \/ RestartUnconfirmed
  \/ StartTurn
  \/ EndTurn
  \/ OpenPrompt
  \/ AnswerPrompt
  \/ ApplyAnswer
  \/ StartTakeover
  \/ AckTakeover
  \/ SendEscape
  \/ DeliverEscape
  \/ Park
  \/ MemoryPark
  \/ Crash
  \/ \E kind \in StopKinds : Stop(kind)
  \/ LegacyMarkActive
  \/ LateSettle
  \/ FinishStop
  \/ CloseUnconfirmed
  \/ ConfirmExit
  \/ Upgrade
  \/ DaemonCrash
  \/ BootReconcile
  \/ LeaseExpire
  \/ OrphanExit
  \/ BeginMove
  \/ SourceStop
  \/ CompleteMove
  \/ SwitchBegin
  \/ SwitchEnd

Spec == Init /\ [][Next]_vars

Faults ==
  \/ RestartUnconfirmed
  \/ StartFailed
  \/ StartAmbiguous
  \/ Dispose
  \/ Park
  \/ MemoryPark
  \/ Crash
  \/ \E kind \in StopKinds : Stop(kind)
  \/ CloseUnconfirmed
  \/ Upgrade
  \/ DaemonCrash
  \/ BeginMove
  \/ SwitchBegin
  \/ LegacyMarkActive
  \/ RestartReplay
  \/ OpenPrompt
  \/ StartTakeover

OperatorRecovers ==
  \/ /\ bstate \in RecoverStates
     /\ \E k \in Kinds : Recover(k)
  \/ /\ bstate \notin RecoverStates
     /\ conv = "stopped"
     /\ Resume("gentle")

FairSpec ==
  /\ Spec
  /\ WF_vars(ClaimStart)
  /\ WF_vars(PublishReady)
  /\ WF_vars(ReapOldChild)
  /\ WF_vars(FeedWake)
  /\ WF_vars(FeedRestart)
  /\ WF_vars(StartTurn)
  /\ WF_vars(EndTurn)
  /\ WF_vars(AnswerPrompt)
  /\ WF_vars(ApplyAnswer)
  /\ WF_vars(AckTakeover)
  /\ WF_vars(DeliverEscape)
  /\ WF_vars(FinishStop)
  /\ WF_vars(ConfirmExit)
  /\ WF_vars(BootReconcile)
  /\ WF_vars(LeaseExpire)
  /\ WF_vars(OrphanExit)
  /\ WF_vars(SourceStop)
  /\ WF_vars(CompleteMove)
  /\ WF_vars(SwitchEnd)
  /\ WF_vars(LateSettle)
  /\ WF_vars(OperatorRecovers)

\* Safety rules.
NoRespawnWhileStopped == ~respawned
InterruptOnlyNamedTurn == ~wrongInterrupt
StoppedHasNoActiveTurn ==
  (conv = "stopped" /\ pilot \notin {"stopping", "unconfirmed"}) => turn = 0
LeaseHeldMatchesPilot ==
  (leaseHolder = "pilot") <=> (pilot \in {"running", "stopping", "unconfirmed"})
NoTwoLocalProviders == Cardinality(liveProcs) <= 1
OrphanOnlyWithWarning == (orphan /\ liveProcs # {}) => warned
KillSettleCancels == ~(msg = "pending" /\ msgStopBy = "kill")
AnchorKeepsQueuedWork == ~(msg = "cancelled" /\ msgStopBy \in {"close", "anchor"})
CloseOnlyWhenIdle == (stopBy = "close" /\ pilot = "stopping") => turn = 0
NoStrandedMessage == msg = "pending" => msgEpoch = epoch
NoOrphanPrompt ==
  /\ prompt # "none" => (pilot = "running" /\ turn > 0)
  /\ prompt = "answered" => answerToken = leaseToken
InflightHasLease ==
  msg = "inflight" => (leaseHolder = "pilot" /\ pilot \in {"running", "stopping"})
RestartOncePerRequest == restartsDone <= restartReqs
NoOpenDuringSwitch == ~openedDuringSwitch
NoTakeoverOutsideTurn ==
  takeover # "none" => (conv = "active" /\ leaseHolder = "pilot" /\ turn > 0 /\ openTurn)
OpenTurnOnlyWhileActive == openTurn => (conv = "active" /\ turn > 0 /\ leaseHolder = "pilot")
UpgradeNeverAmbiguates == ambCause # "upgrade"
StoppedHasNoMove == conv = "stopped" => moveStage = "none"

\* Liveness rules.
NoMoreFaults == ~Faults
Recoverable ==
  \/ conv = "stopped"
  \/ bstate \in RecoverStates
  \/ staleStart
Running == conv = "active" /\ bstate = "ready" /\ pilot = "running"
NeedsLease == pilot \notin {"running", "stopping", "unconfirmed"} \/ restartPending
InBounds ==
  /\ NeedsLease => leaseToken < MaxToken
  /\ (bstate \in RecoverStates \/ moveStage # "none" \/ (pilot = "starting" /\ conv = "stopped"))
       => epoch < MaxEpoch

\* From a stopped session or a binding that needs recovery, the recovery that
\* the operator asks for reaches a running pilot when no new fault occurs and
\* the bounds are not reached.
RecoverableToReady ==
  (<>[][NoMoreFaults]_vars /\ []InBounds) => (Recoverable ~> Running)

\* A device move finishes when no new fault occurs.
MoveCompletes ==
  (<>[][NoMoreFaults]_vars /\ []InBounds) =>
    (moveStage # "none" ~> moveStage = "none")
====

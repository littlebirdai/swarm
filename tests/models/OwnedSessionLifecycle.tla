---- MODULE OwnedSessionLifecycle ----
(* State x event model of one owned (fenced) session. It follows
   docs/architecture/owned-session-lifecycle.md. The server part holds the
   conversation stop state, the binding of the current epoch, the admission
   epoch, the run lease, one human message, one prompt, the restart requests,
   the device move and the account switch. The daemon part holds the pilot,
   the local turn, the pending Escape, the provider processes that the daemon
   tracks, and one orphan provider process that no daemon tracks.
   Each guard is a constant. Each guard-removal configuration sets one guard
   to FALSE and names the rule that then fails. *)
EXTENDS Naturals, FiniteSets

CONSTANTS
  FeedExcludesStopped,
  InterruptChecksTurn,
  InterruptChecksFence,
  CleanStopDuringStart,
  CancelPreKillSettle,
  CloseKeepsWork,
  RecoveryNeedsProof,
  ReconcileBlocksOldChild,
  MintUpdatesAdmission,
  RetargetOnMint,
  PromptsClosedOnLifecycle,
  EscapeRejectsAnswers,
  ParkOnlyIdle,
  DedupeRestart,
  GracefulExit,
  ParkedSourceConfirmsMove,
  OpenTakesAccountGate,
  LegacyWritersNoop,
  MaxEpoch,
  MaxTurn,
  MaxToken,
  MaxRequests

VARIABLES
  conv,              \* server: "active" | "stopped" (session_starts.execution_stopped)
  userStopped,       \* server: the last lifecycle command of the person was kill or close
  stopBy,            \* server: "none" | "kill" | "close"
  epoch,             \* server: head.current_epoch
  admission,         \* server: head.admission_epoch
  bstate,            \* server: execution_bindings.state of the current epoch
  proof,             \* server: disposal of older provider processes is proven
  warned,            \* server: a forced repair showed the orphan warning
  wake,              \* server: resume_generation is ahead of the park record
  restartPending,    \* server: restart_generation is ahead of the pilot
  restartReqs,       \* server: distinct restart request ids
  restartsDone,      \* daemon: graceful reopens done for restart requests
  leaseHolder,       \* server: "none" | "pilot" | "orphan"
  leaseToken,        \* server: fencing token of the latest lease
  moveStage,         \* server: "none" | "preparing" | "source-stopped"
  msg,               \* server: "none" | "pending" | "inflight" | "ambiguous" | "delivered" | "cancelled"
  msgEpoch,          \* server: pending_messages.execution_epoch
  msgStopBy,         \* server: lifecycle command that found the message in flight
  prompt,            \* server: "none" | "open" | "answered" (edge_prompt_answers row)
  answerToken,       \* server: fencing token stamped on the prompt answer
  switching,         \* daemon: an account switch is in progress
  pilot,             \* daemon: "none" | "starting" | "running" | "parked" | "stopping" | "zombie"
  turn,              \* daemon: 0 = idle, else the local turn id
  localTurn,         \* daemon: local turn counter of the current lease
  escTurn,           \* server: turn named by the pending Escape (0 = none)
  escToken,          \* server: fencing token named by the pending Escape
  liveProcs,         \* daemon: epochs that have a provider process the daemon tracks
  orphan,            \* host: a provider process that no daemon tracks is alive
  respawned,         \* history: a pilot opened while the person had stopped the session
  wrongInterrupt,    \* history: an Escape interrupted a turn it did not name
  openedDuringSwitch \* history: a provider opened during an account switch

vars == <<
  conv, userStopped, stopBy, epoch, admission, bstate, proof, warned, wake,
  restartPending, restartReqs, restartsDone, leaseHolder, leaseToken,
  moveStage, msg, msgEpoch, msgStopBy, prompt, answerToken, switching, pilot,
  turn, localTurn, escTurn, escToken, liveProcs, orphan, respawned,
  wrongInterrupt, openedDuringSwitch
>>

RecoverStates == {"start-ambiguous", "quarantined", "failed-final", "stopped"}
Kinds == {"gentle", "restart", "repair", "send"}

Init ==
  /\ conv = "active"
  /\ userStopped = FALSE
  /\ stopBy = "none"
  /\ epoch = 1
  /\ admission = 1
  /\ bstate = "requested"
  /\ proof = TRUE
  /\ warned = FALSE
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
  /\ prompt = "none"
  /\ answerToken = 0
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
OpenAllowed == OpenTakesAccountGate => ~switching
NoOtherLocalChild == ReconcileBlocksOldChild => liveProcs = {}
NextAdmission == IF MintUpdatesAdmission THEN epoch + 1 ELSE admission
RetargetedEpoch ==
  IF RetargetOnMint /\ msg = "pending" /\ msgEpoch = epoch
    THEN epoch + 1
    ELSE msgEpoch
ClosedPrompt == IF PromptsClosedOnLifecycle THEN "none" ELSE prompt

\* claimExecutionStartInDb: requested or retryable failure -> starting.
ClaimStart ==
  /\ FeedOffered
  /\ bstate \in {"requested", "failed-retryable"}
  /\ pilot = "none"
  /\ moveStage = "none"
  /\ OpenAllowed
  /\ NoOtherLocalChild
  /\ bstate' = "starting"
  /\ pilot' = "starting"
  /\ liveProcs' = liveProcs \cup {epoch}
  /\ respawned' = (respawned \/ userStopped)
  /\ openedDuringSwitch' = (openedDuringSwitch \/ switching)
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, proof, warned, wake,
       restartPending, restartReqs, restartsDone, leaseHolder, leaseToken,
       moveStage, msg, msgEpoch, msgStopBy, prompt, answerToken, switching,
       turn, localTurn, escTurn, escToken, orphan, wrongInterrupt
     >>

\* publishReadyBindingInDb: ready, or a clean stop that mints epoch + 1.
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
       conv, userStopped, stopBy, warned, restartReqs, restartsDone,
       moveStage, msgStopBy, prompt, answerToken, switching, turn, escTurn,
       escToken, orphan, respawned, wrongInterrupt, openedDuringSwitch
     >>

\* publishStartOutcomeInDb: failure before effect. The child is gone.
StartFailed ==
  /\ pilot = "starting"
  /\ bstate = "starting"
  /\ bstate' \in {"failed-retryable", "failed-final"}
  /\ pilot' = "none"
  /\ liveProcs' = liveProcs \ {epoch}
  /\ proof' = TRUE
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, warned, wake,
       restartPending, restartReqs, restartsDone, leaseHolder, leaseToken,
       moveStage, msg, msgEpoch, msgStopBy, prompt, answerToken, switching,
       turn, localTurn, escTurn, escToken, orphan, respawned, wrongInterrupt,
       openedDuringSwitch
     >>

\* publishStartOutcomeInDb: ambiguous start. The child can stay tracked or
\* escape the daemon as an orphan.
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
       conv, userStopped, stopBy, epoch, admission, warned, wake,
       restartPending, restartReqs, restartsDone, leaseHolder, leaseToken,
       moveStage, msg, msgEpoch, msgStopBy, prompt, answerToken, switching,
       turn, localTurn, escTurn, escToken, respawned, wrongInterrupt,
       openedDuringSwitch
     >>

\* publishRuntimeDispositionInDb after ready: quarantined with an unconfirmed
\* child, or stopped with a confirmed one. A delivery in flight is ambiguous.
Dispose ==
  /\ pilot = "running"
  /\ bstate = "ready"
  /\ moveStage = "none"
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
  /\ msg' = IF msg = "inflight" THEN "ambiguous" ELSE msg
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, warned, wake,
       restartPending, restartReqs, restartsDone, leaseToken, moveStage,
       msgEpoch, msgStopBy, answerToken, switching, localTurn, escTurn,
       escToken, orphan, respawned, wrongInterrupt, openedDuringSwitch
     >>

\* reconcileWork closes a tracked child that no live pilot owns and reports
\* the local stop proof.
ReapOldChild ==
  /\ \E e \in liveProcs :
       /\ ~(pilot \in {"starting", "running", "stopping", "zombie"} /\ e = epoch)
       /\ liveProcs' = liveProcs \ {e}
  /\ proof' = TRUE
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, warned, wake,
       restartPending, restartReqs, restartsDone, leaseHolder, leaseToken,
       moveStage, msg, msgEpoch, msgStopBy, prompt, answerToken, switching,
       pilot, turn, localTurn, escTurn, escToken, orphan, respawned,
       wrongInterrupt, openedDuringSwitch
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
       ELSE /\ msgEpoch' = RetargetedEpoch
            /\ UNCHANGED <<msg, msgStopBy>>
  /\ UNCHANGED <<
       proof, wake, restartPending, restartReqs, restartsDone, leaseHolder, leaseToken,
       moveStage, prompt, answerToken, switching, pilot, turn, localTurn,
       escTurn, escToken, liveProcs, orphan, respawned, wrongInterrupt,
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
       ELSE UNCHANGED <<msg, msgEpoch, msgStopBy>>
  /\ UNCHANGED <<
       epoch, admission, bstate, proof, warned, restartsDone, leaseHolder,
       leaseToken, moveStage, prompt, answerToken, switching, pilot, turn,
       localTurn, escTurn, escToken, liveProcs, orphan, respawned,
       wrongInterrupt, openedDuringSwitch
     >>

\* The outbox retries restartSession or repairSession with the same request id.
RestartReplay ==
  /\ restartReqs > 0
  /\ ~DedupeRestart
  /\ bstate = "ready"
  /\ restartPending' = TRUE
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       wake, restartReqs, restartsDone, leaseHolder, leaseToken, moveStage,
       msg, msgEpoch, msgStopBy, prompt, answerToken, switching, pilot, turn,
       localTurn, escTurn, escToken, liveProcs, orphan, respawned,
       wrongInterrupt, openedDuringSwitch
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
       restartReqs, restartsDone, moveStage, msg, msgEpoch, msgStopBy, prompt,
       answerToken, switching, turn, escTurn, escToken, orphan, wrongInterrupt
     >>

\* Restart or repair drains and reopens a running pilot under a new lease.
\* Prompt cards of the old lease close and their answers finish.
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
  /\ msg' \in IF msg = "inflight" THEN {"delivered", "ambiguous"} ELSE {msg}
  /\ prompt' = ClosedPrompt
  /\ openedDuringSwitch' = (openedDuringSwitch \/ switching)
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       wake, restartReqs, leaseHolder, moveStage, msgEpoch, msgStopBy,
       answerToken, switching, pilot, escTurn, escToken, liveProcs, orphan,
       respawned, wrongInterrupt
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
  /\ localTurn' = localTurn + 1
  /\ msg' = "inflight"
  /\ msgStopBy' = "none"
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       wake, restartPending, restartReqs, restartsDone, leaseHolder,
       leaseToken, moveStage, msgEpoch, prompt, answerToken, switching, pilot,
       escTurn, escToken, liveProcs, orphan, respawned, wrongInterrupt,
       openedDuringSwitch
     >>

EndTurn ==
  /\ pilot = "running"
  /\ turn > 0
  /\ prompt = "none"
  /\ turn' = 0
  /\ msg' = IF msg = "inflight" THEN "delivered" ELSE msg
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       wake, restartPending, restartReqs, restartsDone, leaseHolder,
       leaseToken, moveStage, msgEpoch, msgStopBy, prompt, answerToken,
       switching, pilot, localTurn, escTurn, escToken, liveProcs, orphan,
       respawned, wrongInterrupt, openedDuringSwitch
     >>

OpenPrompt ==
  /\ pilot = "running"
  /\ turn > 0
  /\ prompt = "none"
  /\ prompt' = "open"
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       wake, restartPending, restartReqs, restartsDone, leaseHolder,
       leaseToken, moveStage, msg, msgEpoch, msgStopBy, answerToken,
       switching, pilot, turn, localTurn, escTurn, escToken, liveProcs,
       orphan, respawned, wrongInterrupt, openedDuringSwitch
     >>

AnswerPrompt ==
  /\ prompt = "open"
  /\ prompt' = "answered"
  /\ answerToken' = leaseToken
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       wake, restartPending, restartReqs, restartsDone, leaseHolder,
       leaseToken, moveStage, msg, msgEpoch, msgStopBy, switching, pilot,
       turn, localTurn, escTurn, escToken, liveProcs, orphan, respawned,
       wrongInterrupt, openedDuringSwitch
     >>

ApplyAnswer ==
  /\ prompt = "answered"
  /\ pilot = "running"
  /\ turn > 0
  /\ answerToken = leaseToken
  /\ prompt' = "none"
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       wake, restartPending, restartReqs, restartsDone, leaseHolder,
       leaseToken, moveStage, msg, msgEpoch, msgStopBy, answerToken,
       switching, pilot, turn, localTurn, escTurn, escToken, liveProcs,
       orphan, respawned, wrongInterrupt, openedDuringSwitch
     >>

\* sendEscapeToSession stamps the open turn and the lease fencing token.
SendEscape ==
  /\ turn > 0
  /\ escTurn = 0
  /\ escTurn' = turn
  /\ escToken' = leaseToken
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       wake, restartPending, restartReqs, restartsDone, leaseHolder,
       leaseToken, moveStage, msg, msgEpoch, msgStopBy, prompt, answerToken,
       switching, pilot, turn, localTurn, liveProcs, orphan, respawned,
       wrongInterrupt, openedDuringSwitch
     >>

\* The daemon delivers Escape. turn.ended closes the cards of the turn.
\* A pending answer for the turn is rejected as stale.
DeliverEscape ==
  /\ escTurn > 0
  /\ escTurn' = 0
  /\ escToken' = 0
  /\ LET turnMatches == (~InterruptChecksTurn) \/ (turn = escTurn)
         fenceMatches == (~InterruptChecksFence) \/ (leaseToken = escToken)
         sameTurn == (turn = escTurn) /\ (leaseToken = escToken)
     IN IF pilot = "running" /\ turn > 0 /\ turnMatches /\ fenceMatches
          THEN /\ turn' = 0
               /\ msg' = IF msg = "inflight" THEN "delivered" ELSE msg
               /\ prompt' =
                    IF EscapeRejectsAnswers \/ prompt = "open" THEN "none" ELSE prompt
               /\ wrongInterrupt' = (wrongInterrupt \/ ~sameTurn)
          ELSE UNCHANGED <<turn, msg, prompt, wrongInterrupt>>
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       wake, restartPending, restartReqs, restartsDone, leaseHolder,
       leaseToken, moveStage, msgEpoch, msgStopBy, answerToken, switching,
       pilot, localTurn, liveProcs, orphan, respawned, openedDuringSwitch
     >>

ParkStep ==
  /\ pilot' = "parked"
  /\ leaseHolder' = "none"
  /\ liveProcs' = liveProcs \ {epoch}
  /\ turn' = 0
  /\ localTurn' = 0
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       wake, restartPending, restartReqs, restartsDone, leaseToken, moveStage,
       msg, msgEpoch, msgStopBy, prompt, answerToken, switching, escTurn,
       escToken, orphan, respawned, wrongInterrupt, openedDuringSwitch
     >>

Idle == turn = 0 /\ prompt = "none" /\ msg # "inflight" /\ moveStage = "none"

\* Idle close: the pilot parks cleanly.
Park ==
  /\ pilot = "running"
  /\ Idle
  /\ ParkStep

\* Memory pressure parks an owned pilot. The pass assumes the pilot is idle.
MemoryPark ==
  /\ pilot = "running"
  /\ ParkOnlyIdle => Idle
  /\ ParkStep

\* Provider crash or lease loss.
Crash ==
  /\ pilot = "running"
  /\ pilot' = "parked"
  /\ leaseHolder' = "none"
  /\ liveProcs' = liveProcs \ {epoch}
  /\ turn' = 0
  /\ localTurn' = 0
  /\ msg' = IF msg = "inflight" THEN "ambiguous" ELSE msg
  /\ prompt' = ClosedPrompt
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       wake, restartPending, restartReqs, restartsDone, leaseToken, moveStage,
       msgEpoch, msgStopBy, answerToken, switching, escTurn, escToken, orphan,
       respawned, wrongInterrupt, openedDuringSwitch
     >>

\* killConversation or close. Kill cancels queued work. Close keeps it.
Stop(kind) ==
  /\ conv = "active"
  /\ conv' = "stopped"
  /\ userStopped' = TRUE
  /\ stopBy' = kind
  /\ msg' = IF msg = "pending" /\ kind = "kill" THEN "cancelled" ELSE msg
  /\ msgStopBy' = IF msg \in {"pending", "inflight"} THEN kind ELSE msgStopBy
  /\ prompt' = ClosedPrompt
  /\ pilot' = CASE pilot = "running" -> "stopping"
                [] pilot = "parked" -> "none"
                [] OTHER -> pilot
  /\ wake' = FALSE
  /\ restartPending' = FALSE
  /\ UNCHANGED <<
       epoch, admission, bstate, proof, warned, restartReqs, restartsDone,
       leaseHolder, leaseToken, moveStage, msgEpoch, answerToken, switching,
       turn, localTurn, escTurn, escToken, liveProcs, orphan, respawned,
       wrongInterrupt, openedDuringSwitch
     >>

\* A retryable or proven-no-effect settle of a delivery that a kill or a
\* close found in flight. Kill cancels by kill generation. Close requeues.
LateSettle ==
  /\ msg = "inflight"
  /\ msgStopBy # "none"
  /\ msg' \in {
       "delivered",
       IF msgStopBy = "kill"
         THEN (IF CancelPreKillSettle THEN "cancelled" ELSE "pending")
         ELSE (IF CloseKeepsWork THEN "pending" ELSE "cancelled")
     }
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       wake, restartPending, restartReqs, restartsDone, leaseHolder,
       leaseToken, moveStage, msgEpoch, msgStopBy, prompt, answerToken,
       switching, pilot, turn, localTurn, escTurn, escToken, liveProcs,
       orphan, respawned, wrongInterrupt, openedDuringSwitch
     >>

\* The stopping pilot settles its delivery, closes the child, and releases
\* the lease while the conversation is stopped.
FinishStop ==
  /\ pilot = "stopping"
  /\ msg # "inflight"
  /\ pilot' = "none"
  /\ leaseHolder' = "none"
  /\ liveProcs' = liveProcs \ {epoch}
  /\ proof' = TRUE
  /\ turn' = 0
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, warned, wake,
       restartPending, restartReqs, restartsDone, leaseToken, moveStage, msg,
       msgEpoch, msgStopBy, prompt, answerToken, switching, localTurn, escTurn,
       escToken, orphan, respawned, wrongInterrupt, openedDuringSwitch
     >>

\* closeOwnedProvider cannot confirm the exit. The pilot keeps the lease.
CloseUnconfirmed ==
  /\ pilot = "stopping"
  /\ msg # "inflight"
  /\ pilot' = "zombie"
  /\ turn' = 0
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       wake, restartPending, restartReqs, restartsDone, leaseHolder,
       leaseToken, moveStage, msg, msgEpoch, msgStopBy, prompt, answerToken,
       switching, localTurn, escTurn, escToken, liveProcs, orphan, respawned,
       wrongInterrupt, openedDuringSwitch
     >>

ZombieExit ==
  /\ pilot = "zombie"
  /\ pilot' = "none"
  /\ leaseHolder' = "none"
  /\ liveProcs' = liveProcs \ {epoch}
  /\ proof' = TRUE
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, warned, wake,
       restartPending, restartReqs, restartsDone, leaseToken, moveStage, msg,
       msgEpoch, msgStopBy, prompt, answerToken, switching, turn, localTurn,
       escTurn, escToken, orphan, respawned, wrongInterrupt, openedDuringSwitch
     >>

\* Daemon exit for a restart, a build-id upgrade, or a second daemon. A
\* graceful exit closes every tracked child and releases the lease. Without it,
\* children survive as an orphan that still holds the lease, while the new
\* boot id is taken as disposal proof.
DaemonExit ==
  /\ pilot # "none" \/ liveProcs # {}
  /\ pilot' = "none"
  /\ turn' = 0
  /\ localTurn' = 0
  /\ liveProcs' = {}
  /\ proof' = TRUE
  /\ msg' = IF msg = "inflight" THEN "ambiguous" ELSE msg
  /\ prompt' = "none"
  /\ bstate' = IF bstate = "starting" THEN "requested" ELSE bstate
  /\ IF GracefulExit
       THEN /\ leaseHolder' = "none"
            /\ UNCHANGED orphan
       ELSE /\ leaseHolder' = IF leaseHolder = "pilot" THEN "orphan" ELSE leaseHolder
            /\ orphan' = (orphan \/ liveProcs # {})
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, warned, wake,
       restartPending, restartReqs, restartsDone, leaseToken, moveStage,
       msgEpoch, msgStopBy, answerToken, switching, escTurn, escToken,
       respawned, wrongInterrupt, openedDuringSwitch
     >>

LeaseExpire ==
  /\ leaseHolder = "orphan"
  /\ leaseHolder' = "none"
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       wake, restartPending, restartReqs, restartsDone, leaseToken, moveStage,
       msg, msgEpoch, msgStopBy, prompt, answerToken, switching, pilot, turn,
       localTurn, escTurn, escToken, liveProcs, orphan, respawned,
       wrongInterrupt, openedDuringSwitch
     >>

OrphanExit ==
  /\ orphan
  /\ orphan' = FALSE
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       wake, restartPending, restartReqs, restartsDone, leaseHolder,
       leaseToken, moveStage, msg, msgEpoch, msgStopBy, prompt, answerToken,
       switching, pilot, turn, localTurn, escTurn, escToken, liveProcs,
       respawned, wrongInterrupt, openedDuringSwitch
     >>

BeginMove ==
  /\ conv = "active"
  /\ bstate = "ready"
  /\ moveStage = "none"
  /\ epoch < MaxEpoch
  /\ moveStage' = "preparing"
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       wake, restartPending, restartReqs, restartsDone, leaseHolder,
       leaseToken, msg, msgEpoch, msgStopBy, prompt, answerToken, switching,
       pilot, turn, localTurn, escTurn, escToken, liveProcs, orphan,
       respawned, wrongInterrupt, openedDuringSwitch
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
       wake, restartPending, restartReqs, restartsDone, leaseToken, msg,
       msgEpoch, msgStopBy, prompt, answerToken, switching, turn, escTurn,
       escToken, orphan, respawned, wrongInterrupt, openedDuringSwitch
     >>

\* activateDeviceMove mints the destination epoch and retargets unstarted rows.
CompleteMove ==
  /\ moveStage = "source-stopped"
  /\ leaseHolder = "none"
  /\ moveStage' = "none"
  /\ epoch' = epoch + 1
  /\ admission' = NextAdmission
  /\ bstate' = "requested"
  /\ msgEpoch' = RetargetedEpoch
  /\ UNCHANGED <<
       conv, userStopped, stopBy, proof, warned, wake, restartPending,
       restartReqs, restartsDone, leaseHolder, leaseToken, msg, msgStopBy,
       prompt, answerToken, switching, pilot, turn, localTurn, escTurn,
       escToken, liveProcs, orphan, respawned, wrongInterrupt,
       openedDuringSwitch
     >>

SwitchBegin ==
  /\ ~switching
  /\ restartReqs < MaxRequests
  /\ switching' = TRUE
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       wake, restartPending, restartReqs, restartsDone, leaseHolder,
       leaseToken, moveStage, msg, msgEpoch, msgStopBy, prompt, answerToken,
       pilot, turn, localTurn, escTurn, escToken, liveProcs, orphan,
       respawned, wrongInterrupt, openedDuringSwitch
     >>

\* switch_account ends with requestOwnedResume({ restart: true }).
SwitchEnd ==
  /\ switching
  /\ switching' = FALSE
  /\ restartReqs' = restartReqs + 1
  /\ restartPending' = (restartPending \/ (bstate = "ready" /\ moveStage = "none" /\ conv = "active"))
  /\ UNCHANGED <<
       conv, userStopped, stopBy, epoch, admission, bstate, proof, warned,
       wake, restartsDone, leaseHolder, leaseToken, moveStage, msg, msgEpoch,
       msgStopBy, prompt, answerToken, pilot, turn, localTurn, escTurn,
       escToken, liveProcs, orphan, respawned, wrongInterrupt,
       openedDuringSwitch
     >>

\* markSessionActive from a transcript or watchdog path.
LegacyMarkActive ==
  /\ ~LegacyWritersNoop
  /\ conv = "stopped"
  /\ conv' = "active"
  /\ UNCHANGED <<
       userStopped, stopBy, epoch, admission, bstate, proof, warned, wake,
       restartPending, restartReqs, restartsDone, leaseHolder, leaseToken,
       moveStage, msg, msgEpoch, msgStopBy, prompt, answerToken, switching,
       pilot, turn, localTurn, escTurn, escToken, liveProcs, orphan,
       respawned, wrongInterrupt, openedDuringSwitch
     >>

OperatorRecovers ==
  \/ /\ bstate \in RecoverStates
     /\ \E k \in Kinds : Recover(k)
  \/ /\ bstate \notin RecoverStates
     /\ conv = "stopped"
     /\ Resume("gentle")

Faults ==
  \/ StartFailed \/ StartAmbiguous \/ Dispose \/ Park \/ MemoryPark \/ Crash
  \/ (\E k \in {"kill", "close"} : Stop(k)) \/ CloseUnconfirmed \/ DaemonExit
  \/ BeginMove \/ SwitchBegin \/ LegacyMarkActive \/ RestartReplay \/ OpenPrompt

Next ==
  \/ ClaimStart
  \/ PublishReady
  \/ ReapOldChild
  \/ \E k \in Kinds : Recover(k) \/ Resume(k)
  \/ FeedWake
  \/ FeedRestart
  \/ StartTurn
  \/ EndTurn
  \/ AnswerPrompt
  \/ ApplyAnswer
  \/ SendEscape
  \/ DeliverEscape
  \/ LateSettle
  \/ FinishStop
  \/ ZombieExit
  \/ LeaseExpire
  \/ OrphanExit
  \/ SourceStop
  \/ CompleteMove
  \/ SwitchEnd
  \/ Faults

Spec == Init /\ [][Next]_vars

FairSpec ==
  /\ Spec
  /\ WF_vars(ClaimStart)
  /\ WF_vars(PublishReady)
  /\ WF_vars(ReapOldChild)
  /\ WF_vars(FeedWake)
  /\ WF_vars(FeedRestart)
  /\ WF_vars(EndTurn)
  /\ WF_vars(AnswerPrompt)
  /\ WF_vars(ApplyAnswer)
  /\ WF_vars(DeliverEscape)
  /\ WF_vars(LateSettle)
  /\ WF_vars(FinishStop)
  /\ WF_vars(ZombieExit)
  /\ WF_vars(LeaseExpire)
  /\ WF_vars(OrphanExit)
  /\ WF_vars(SourceStop)
  /\ WF_vars(CompleteMove)
  /\ WF_vars(SwitchEnd)
  /\ WF_vars(OperatorRecovers)

\* Safety rules.
NoRespawnWhileStopped == ~respawned
InterruptOnlyNamedTurn == ~wrongInterrupt
StoppedHasNoActiveTurn ==
  (conv = "stopped" /\ pilot \notin {"stopping", "zombie"}) => turn = 0
LeaseHeldMatchesPilot ==
  (leaseHolder = "pilot") <=> (pilot \in {"running", "stopping", "zombie"})
NoTwoLocalProviders == Cardinality(liveProcs) <= 1
OrphanOnlyWithWarning == (orphan /\ liveProcs # {}) => warned
KillSettleCancels == ~(msg = "pending" /\ msgStopBy = "kill")
CloseKeepsQueuedWork == ~(msg = "cancelled" /\ msgStopBy = "close")
NoStrandedMessage == msg = "pending" => msgEpoch = epoch
NoOrphanPrompt ==
  /\ prompt # "none" => (pilot = "running" /\ turn > 0)
  /\ prompt = "answered" => answerToken = leaseToken
InflightHasLease ==
  msg = "inflight" => (leaseHolder = "pilot" /\ pilot \in {"running", "stopping"})
RestartOncePerRequest == restartsDone <= restartReqs
NoOpenDuringSwitch == ~openedDuringSwitch

\* Liveness rules.
NoMoreFaults == ~Faults
Recoverable == conv = "stopped" \/ bstate \in RecoverStates
Running == conv = "active" /\ bstate = "ready" /\ pilot = "running"
InBounds ==
  /\ leaseToken < MaxToken
  /\ (bstate \in RecoverStates \/ moveStage # "none" \/ (pilot = "starting" /\ conv = "stopped"))
       => epoch < MaxEpoch

\* From a stopped, ambiguous, quarantined, final-failure or stopped binding,
\* the recovery that the operator asks for reaches a running pilot when no
\* new fault occurs and the bounds are not reached.
RecoverableToReady ==
  (<>[][NoMoreFaults]_vars /\ []InBounds) => (Recoverable ~> Running)

\* A device move finishes when no new fault occurs.
MoveCompletes ==
  (<>[][NoMoreFaults]_vars /\ []InBounds) =>
    (moveStage # "none" ~> moveStage = "none")
====

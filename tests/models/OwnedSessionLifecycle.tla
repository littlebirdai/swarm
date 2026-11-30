---- MODULE OwnedSessionLifecycle ----
(* Complete state x event model of an owned (fenced) session matching
   docs/architecture/owned-session-lifecycle.md. Covers binding epochs,
   conversation stop state, pilot, run lease, pre-kill late settles,
   turn/fence-scoped Escape interrupts, startup kills, and recovery liveness. *)
EXTENDS Naturals

CONSTANTS
  FeedExcludesStopped,
  CleanStopDuringStart,
  InterruptChecksTurn,
  InterruptChecksFence,
  CancelPreKillSettle,
  RecoverAmbiguousOnRestart,
  MaxTurn,
  MaxGen,
  MaxToken

VARIABLES
  convStatus,            \* server: "active" | "stopped"
  bindingState,          \* server: "requested" | "starting" | "ready" | "start-ambiguous" | "quarantined"
  resumeGen,             \* server: 0..MaxGen
  restartGen,            \* server: 0..MaxGen (explicit restart / repair only)
  leaseToken,            \* server: monotonic lease fencing token (0..MaxToken)
  leaseHeld,             \* server: TRUE while daemon holds the run lease
  staleStartClaim,       \* daemon: TRUE when a start claim from an earlier feed poll is in flight
  pilot,                 \* daemon: "none" | "running" | "parked" | "stopping"
  parkedGen,             \* daemon: resumeGen at park time
  pilotRestartGen,       \* daemon: restartGen when pilot opened
  turn,                  \* daemon: 0 = idle, 1..MaxTurn = active local turn
  localTurnCounter,      \* resets on Park, FeedRestart, Crash/LeaseLoss, and DaemonRestart
  pendingInterruptTurn,  \* 0 = none, 1..MaxTurn = Escape naming that local turn
  pendingInterruptToken, \* 0 = none, 1..MaxToken = Escape fencing token
  preKillMsgInFlight,    \* TRUE when a delivery started before a kill is still unsettled
  preKillMsgRequeued,    \* TRUE if a late settle after kill requeued a pre-kill message
  startupKillStuck,      \* TRUE if a kill during startup wedged the binding
  respawnedWhileStopped, \* TRUE if daemon launched while convStatus = "stopped"
  wrongTurnInterrupted   \* TRUE if an interrupt hit a different turn or lease

vars == <<
  convStatus, bindingState, resumeGen, restartGen, leaseToken, leaseHeld,
  staleStartClaim, pilot, parkedGen, pilotRestartGen, turn, localTurnCounter,
  pendingInterruptTurn, pendingInterruptToken, preKillMsgInFlight,
  preKillMsgRequeued, startupKillStuck, respawnedWhileStopped,
  wrongTurnInterrupted
>>

Init ==
  /\ convStatus = "active"
  /\ bindingState = "requested"
  /\ resumeGen = 0
  /\ restartGen = 0
  /\ leaseToken = 0
  /\ leaseHeld = FALSE
  /\ staleStartClaim = FALSE
  /\ pilot = "none"
  /\ parkedGen = 0
  /\ pilotRestartGen = 0
  /\ turn = 0
  /\ localTurnCounter = 0
  /\ pendingInterruptTurn = 0
  /\ pendingInterruptToken = 0
  /\ preKillMsgInFlight = FALSE
  /\ preKillMsgRequeued = FALSE
  /\ startupKillStuck = FALSE
  /\ respawnedWhileStopped = FALSE
  /\ wrongTurnInterrupted = FALSE

FeedOffered == FeedExcludesStopped => convStatus = "active"

\* Daemon reads a start item from the work feed before a possible concurrent Kill.
ReadFeedForStart ==
  /\ FeedOffered
  /\ bindingState = "requested"
  /\ ~leaseHeld
  /\ pilot = "none"
  /\ ~staleStartClaim
  /\ staleStartClaim' = TRUE
  /\ UNCHANGED <<
       convStatus, bindingState, resumeGen, restartGen, leaseToken, leaseHeld,
       pilot, parkedGen, pilotRestartGen, turn, localTurnCounter,
       pendingInterruptTurn, pendingInterruptToken, preKillMsgInFlight,
       preKillMsgRequeued, startupKillStuck, respawnedWhileStopped,
       wrongTurnInterrupted
     >>

\* In-flight start claim reaches claimExecutionStartInDb (requested -> starting).
ClaimStart ==
  /\ staleStartClaim
  /\ staleStartClaim' = FALSE
  /\ IF bindingState = "requested" /\ ~leaseHeld /\ pilot = "none" /\ leaseToken < MaxToken /\ FeedOffered
       THEN bindingState' = "starting"
       ELSE UNCHANGED bindingState
  /\ UNCHANGED <<
       convStatus, resumeGen, restartGen, leaseToken, leaseHeld, pilot,
       parkedGen, pilotRestartGen, turn, localTurnCounter,
       pendingInterruptTurn, pendingInterruptToken, preKillMsgInFlight,
       preKillMsgRequeued, startupKillStuck, respawnedWhileStopped,
       wrongTurnInterrupted
     >>

\* Daemon finishes starting provider and calls publishReadyBindingInDb.
PublishReady ==
  /\ bindingState = "starting"
  /\ IF FeedOffered
       THEN /\ bindingState' = "ready"
            /\ pilot' = "running"
            /\ leaseHeld' = TRUE
            /\ leaseToken' = leaseToken + 1
            /\ pilotRestartGen' = restartGen
            /\ respawnedWhileStopped' = (respawnedWhileStopped \/ convStatus = "stopped")
            /\ UNCHANGED startupKillStuck
       ELSE /\ bindingState' = IF CleanStopDuringStart THEN "requested" ELSE "quarantined"
            /\ startupKillStuck' = (startupKillStuck \/ ~CleanStopDuringStart)
            /\ UNCHANGED <<pilot, leaseHeld, leaseToken, pilotRestartGen, respawnedWhileStopped>>
  /\ UNCHANGED <<
       convStatus, resumeGen, restartGen, staleStartClaim, parkedGen, turn,
       localTurnCounter, pendingInterruptTurn, pendingInterruptToken,
       preKillMsgInFlight, preKillMsgRequeued, wrongTurnInterrupted
     >>

\* Start fails ambiguously before ready publication (publishStartOutcomeInDb).
PublishStartAmbiguous ==
  /\ bindingState = "starting"
  /\ convStatus = "active"
  /\ bindingState' = "start-ambiguous"
  /\ UNCHANGED <<
       convStatus, resumeGen, restartGen, leaseToken, leaseHeld,
       staleStartClaim, pilot, parkedGen, pilotRestartGen, turn,
       localTurnCounter, pendingInterruptTurn, pendingInterruptToken,
       preKillMsgInFlight, preKillMsgRequeued, startupKillStuck,
       respawnedWhileStopped, wrongTurnInterrupted
     >>

\* Work feed wakes a ready binding's daemon pilot with a new lease fencing token.
FeedWake ==
  /\ FeedOffered
  /\ bindingState = "ready"
  /\ ~leaseHeld
  /\ leaseToken < MaxToken
  /\ (pilot = "none" \/ (pilot = "parked" /\ resumeGen > parkedGen))
  /\ pilot' = "running"
  /\ leaseHeld' = TRUE
  /\ leaseToken' = leaseToken + 1
  /\ pilotRestartGen' = restartGen
  /\ staleStartClaim' = FALSE
  /\ respawnedWhileStopped' = (respawnedWhileStopped \/ convStatus = "stopped")
  /\ UNCHANGED <<
       convStatus, bindingState, resumeGen, restartGen, parkedGen, turn,
       localTurnCounter, pendingInterruptTurn, pendingInterruptToken,
       preKillMsgInFlight, preKillMsgRequeued, startupKillStuck,
       wrongTurnInterrupted
     >>

\* Explicit restart / repair gracefully drains and reopens a live running pilot.
FeedRestart ==
  /\ FeedOffered
  /\ bindingState = "ready"
  /\ pilot = "running"
  /\ restartGen > pilotRestartGen
  /\ leaseToken < MaxToken
  /\ leaseToken' = leaseToken + 1
  /\ pilotRestartGen' = restartGen
  /\ turn' = 0
  /\ localTurnCounter' = 0
  /\ preKillMsgInFlight' = FALSE
  /\ UNCHANGED <<
       convStatus, bindingState, resumeGen, restartGen, leaseHeld,
       staleStartClaim, pilot, parkedGen, pendingInterruptTurn,
       pendingInterruptToken, preKillMsgRequeued, startupKillStuck,
       respawnedWhileStopped, wrongTurnInterrupted
     >>

\* Running pilot starts a new local turn from a human send / delivery permit.
StartTurn ==
  /\ pilot = "running"
  /\ turn = 0
  /\ localTurnCounter < MaxTurn
  /\ turn' = localTurnCounter + 1
  /\ localTurnCounter' = localTurnCounter + 1
  /\ preKillMsgInFlight' = TRUE
  /\ UNCHANGED <<
       convStatus, bindingState, resumeGen, restartGen, leaseToken, leaseHeld,
       staleStartClaim, pilot, parkedGen, pilotRestartGen,
       pendingInterruptTurn, pendingInterruptToken, preKillMsgRequeued,
       startupKillStuck, respawnedWhileStopped, wrongTurnInterrupted
     >>

\* Active turn finishes normally and delivery settles.
EndTurn ==
  /\ pilot = "running"
  /\ turn > 0
  /\ turn' = 0
  /\ preKillMsgInFlight' = FALSE
  /\ UNCHANGED <<
       convStatus, bindingState, resumeGen, restartGen, leaseToken, leaseHeld,
       staleStartClaim, pilot, parkedGen, pilotRestartGen, localTurnCounter,
       pendingInterruptTurn, pendingInterruptToken, preKillMsgRequeued,
       startupKillStuck, respawnedWhileStopped, wrongTurnInterrupted
     >>

\* Late retryable or proven-no-effect settle arrives after Kill while releasing.
LateSettleAfterKill ==
  /\ convStatus = "stopped"
  /\ preKillMsgInFlight
  /\ preKillMsgInFlight' = FALSE
  /\ preKillMsgRequeued' = (preKillMsgRequeued \/ ~CancelPreKillSettle)
  /\ UNCHANGED <<
       convStatus, bindingState, resumeGen, restartGen, leaseToken, leaseHeld,
       staleStartClaim, pilot, parkedGen, pilotRestartGen, turn,
       localTurnCounter, pendingInterruptTurn, pendingInterruptToken,
       startupKillStuck, respawnedWhileStopped, wrongTurnInterrupted
     >>

\* User presses Escape during an active turn; server stamps turn and lease token.
SendEscape ==
  /\ turn > 0
  /\ pendingInterruptTurn = 0
  /\ pendingInterruptTurn' = turn
  /\ pendingInterruptToken' = leaseToken
  /\ UNCHANGED <<
       convStatus, bindingState, resumeGen, restartGen, leaseToken, leaseHeld,
       staleStartClaim, pilot, parkedGen, pilotRestartGen, turn,
       localTurnCounter, preKillMsgInFlight, preKillMsgRequeued,
       startupKillStuck, respawnedWhileStopped, wrongTurnInterrupted
     >>

\* Daemon delivers Escape to the owned pilot.
DeliverEscape ==
  /\ pendingInterruptTurn > 0
  /\ pendingInterruptTurn' = 0
  /\ pendingInterruptToken' = 0
  /\ LET turnMatches == (~InterruptChecksTurn) \/ (turn = pendingInterruptTurn)
         fenceMatches == (~InterruptChecksFence) \/ (leaseToken = pendingInterruptToken)
         sameActualTurn == (turn = pendingInterruptTurn) /\ (leaseToken = pendingInterruptToken)
     IN IF pilot = "running" /\ turn > 0 /\ turnMatches /\ fenceMatches
          THEN /\ turn' = 0
               /\ preKillMsgInFlight' = FALSE
               /\ wrongTurnInterrupted' = (wrongTurnInterrupted \/ ~sameActualTurn)
          ELSE UNCHANGED <<turn, preKillMsgInFlight, wrongTurnInterrupted>>
  /\ UNCHANGED <<
       convStatus, bindingState, resumeGen, restartGen, leaseToken, leaseHeld,
       staleStartClaim, pilot, parkedGen, pilotRestartGen, localTurnCounter,
       preKillMsgRequeued, startupKillStuck, respawnedWhileStopped
     >>

\* Idle pilot parks cleanly; provider process closes and releases lease.
Park ==
  /\ pilot = "running"
  /\ turn = 0
  /\ pilot' = "parked"
  /\ leaseHeld' = FALSE
  /\ parkedGen' = resumeGen
  /\ localTurnCounter' = 0
  /\ UNCHANGED <<
       convStatus, bindingState, resumeGen, restartGen, leaseToken,
       staleStartClaim, pilotRestartGen, turn, pendingInterruptTurn,
       pendingInterruptToken, preKillMsgInFlight, preKillMsgRequeued,
       startupKillStuck, respawnedWhileStopped, wrongTurnInterrupted
     >>

\* Provider process crash or lease loss closes pilot and releases lease.
ProcessCrashOrLeaseLoss ==
  /\ pilot = "running"
  /\ pilot' = "parked"
  /\ leaseHeld' = FALSE
  /\ parkedGen' = resumeGen
  /\ turn' = 0
  /\ localTurnCounter' = 0
  /\ preKillMsgInFlight' = FALSE
  /\ UNCHANGED <<
       convStatus, bindingState, resumeGen, restartGen, leaseToken,
       staleStartClaim, pilotRestartGen, pendingInterruptTurn,
       pendingInterruptToken, preKillMsgRequeued, startupKillStuck,
       respawnedWhileStopped, wrongTurnInterrupted
     >>

\* Server kills or closes the session; daemon begins closing any live pilot.
Kill ==
  /\ convStatus = "active"
  /\ convStatus' = "stopped"
  /\ pilot' = IF pilot \in {"running", "stopping"} THEN "stopping" ELSE "none"
  /\ turn' = 0
  /\ localTurnCounter' = 0
  /\ UNCHANGED <<
       bindingState, resumeGen, restartGen, leaseToken, leaseHeld,
       staleStartClaim, parkedGen, pilotRestartGen, pendingInterruptTurn,
       pendingInterruptToken, preKillMsgInFlight, preKillMsgRequeued,
       startupKillStuck, respawnedWhileStopped, wrongTurnInterrupted
     >>

\* Daemon finishes closing a stopping pilot and releases its lease even while stopped.
FinishStop ==
  /\ pilot = "stopping"
  /\ pilot' = "none"
  /\ leaseHeld' = FALSE
  /\ UNCHANGED <<
       convStatus, bindingState, resumeGen, restartGen, leaseToken,
       staleStartClaim, parkedGen, pilotRestartGen, turn, localTurnCounter,
       pendingInterruptTurn, pendingInterruptToken, preKillMsgInFlight,
       preKillMsgRequeued, startupKillStuck, respawnedWhileStopped,
       wrongTurnInterrupted
     >>

\* Decision D27: daemon restart ends every owned run, releases lease, and resets local turn counter.
DaemonRestart ==
  /\ (pilot # "none" \/ staleStartClaim \/ bindingState = "starting")
  /\ pilot' = "none"
  /\ leaseHeld' = FALSE
  /\ staleStartClaim' = FALSE
  /\ bindingState' = IF bindingState = "starting" THEN "requested" ELSE bindingState
  /\ parkedGen' = 0
  /\ turn' = 0
  /\ localTurnCounter' = 0
  /\ preKillMsgInFlight' = FALSE
  /\ UNCHANGED <<
       convStatus, resumeGen, restartGen, leaseToken, pilotRestartGen,
       pendingInterruptTurn, pendingInterruptToken, preKillMsgRequeued,
       startupKillStuck, respawnedWhileStopped, wrongTurnInterrupted
     >>

\* Gentle resume (or human send revival): revives stopped/ambiguous/quarantined; leaves running pilot undisturbed.
GentleResume ==
  /\ resumeGen < MaxGen
  /\ (bindingState \in {"start-ambiguous", "quarantined"} => RecoverAmbiguousOnRestart)
  /\ convStatus' = "active"
  /\ bindingState' = IF bindingState \in {"start-ambiguous", "quarantined"} THEN "requested" ELSE bindingState
  /\ resumeGen' = resumeGen + 1
  /\ UNCHANGED <<
       restartGen, leaseToken, leaseHeld, staleStartClaim, pilot, parkedGen,
       pilotRestartGen, turn, localTurnCounter, pendingInterruptTurn,
       pendingInterruptToken, preKillMsgInFlight, preKillMsgRequeued,
       startupKillStuck, respawnedWhileStopped, wrongTurnInterrupted
     >>

\* Explicit restart / repair: revives or restarts the session and mints a fresh epoch if ambiguous/quarantined.
ExplicitRestart ==
  /\ resumeGen < MaxGen
  /\ restartGen < MaxGen
  /\ (bindingState \in {"start-ambiguous", "quarantined"} => RecoverAmbiguousOnRestart)
  /\ convStatus' = "active"
  /\ bindingState' = IF bindingState \in {"start-ambiguous", "quarantined"} THEN "requested" ELSE bindingState
  /\ resumeGen' = resumeGen + 1
  /\ restartGen' = restartGen + 1
  /\ UNCHANGED <<
       leaseToken, leaseHeld, staleStartClaim, pilot, parkedGen,
       pilotRestartGen, turn, localTurnCounter, pendingInterruptTurn,
       pendingInterruptToken, preKillMsgInFlight, preKillMsgRequeued,
       startupKillStuck, respawnedWhileStopped, wrongTurnInterrupted
     >>

AtBound ==
  /\ pendingInterruptTurn = 0
  /\ ~staleStartClaim
  /\ bindingState # "starting"
  /\ pilot # "stopping"
  /\ ~preKillMsgInFlight
  /\ \/ (convStatus = "stopped" /\ pilot = "none" /\ resumeGen = MaxGen)
     \/ (leaseToken = MaxToken /\ pilot \in {"none", "parked"} /\ (convStatus = "active" => resumeGen = MaxGen))
     \/ (bindingState \in {"start-ambiguous", "quarantined"} /\ ~RecoverAmbiguousOnRestart)
  /\ UNCHANGED vars

Next ==
  \/ ReadFeedForStart
  \/ ClaimStart
  \/ PublishReady
  \/ PublishStartAmbiguous
  \/ FeedWake
  \/ FeedRestart
  \/ StartTurn
  \/ EndTurn
  \/ LateSettleAfterKill
  \/ SendEscape
  \/ DeliverEscape
  \/ Park
  \/ ProcessCrashOrLeaseLoss
  \/ Kill
  \/ FinishStop
  \/ DaemonRestart
  \/ GentleResume
  \/ ExplicitRestart
  \/ AtBound

Spec == Init /\ [][Next]_vars

FairSpec ==
  /\ Spec
  /\ WF_vars(FinishStop)
  /\ WF_vars(ReadFeedForStart)
  /\ WF_vars(ClaimStart)
  /\ WF_vars(PublishReady)
  /\ WF_vars(FeedWake)
  /\ WF_vars(GentleResume)
  /\ WF_vars(ExplicitRestart)

NoRespawnWhileStopped == ~respawnedWhileStopped
InterruptOnlyNamedTurn == ~wrongTurnInterrupted
StoppedHasNoActiveTurn == convStatus = "stopped" => turn = 0
LeaseHeldMatchesPilot == leaseHeld <=> pilot \in {"running", "stopping"}
RecoverableAfterStartupKill == ~startupKillStuck
NoPreKillMessageRequeued == ~preKillMsgRequeued

NoMoreFaults ==
  ~Kill /\ ~PublishStartAmbiguous /\ ~ProcessCrashOrLeaseLoss /\ ~DaemonRestart /\ ~Park

\* From any stopped, start-ambiguous, or quarantined state (with budget and no further faults),
\* explicit resume/restart reaches ready with an active session.
RecoverableToReady ==
  (
    <>[][NoMoreFaults]_vars
    /\ [](leaseToken < MaxToken \/ bindingState = "ready")
    /\ []((convStatus = "stopped" \/ bindingState \in {"start-ambiguous", "quarantined"}) => resumeGen < MaxGen)
  ) =>
    ((convStatus = "stopped" \/ bindingState \in {"start-ambiguous", "quarantined"})
      ~> (bindingState = "ready" /\ convStatus = "active"))
====

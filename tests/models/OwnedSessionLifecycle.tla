---- MODULE OwnedSessionLifecycle ----
(* An owned (fenced) session across start, active turns, turn-scoped Escape
   interrupts, parking, kill, daemon restarts (D27), and explicit resume.
   The server is the single authority for conversation lifecycle: once killed,
   executionWorkFor omits the session until an explicit resume revives it and
   advances resumeGen. *)
EXTENDS Naturals

CONSTANTS
  FeedExcludesStopped,
  InterruptChecksTurn,
  MaxTurn,
  MaxGen

VARIABLES
  convStatus,            \* server: "active" | "stopped"
  resumeGen,             \* server: 0..MaxGen
  pilot,                 \* daemon: "none" | "running" | "parked" | "stopping"
  parkedGen,             \* daemon: resumeGen at park time
  turn,                  \* daemon: 0 = idle, 1..MaxTurn = active turn
  nextTurn,              \* monotonic turn counter
  pendingInterrupt,      \* 0 = none, 1..MaxTurn = Escape naming that turn
  respawnedWhileStopped, \* TRUE if daemon launched while convStatus = "stopped"
  wrongTurnInterrupted   \* TRUE if an interrupt hit a turn other than pendingInterrupt

vars == <<
  convStatus, resumeGen, pilot, parkedGen, turn, nextTurn,
  pendingInterrupt, respawnedWhileStopped, wrongTurnInterrupted
>>

Init ==
  /\ convStatus = "active"
  /\ resumeGen = 0
  /\ pilot = "none"
  /\ parkedGen = 0
  /\ turn = 0
  /\ nextTurn = 0
  /\ pendingInterrupt = 0
  /\ respawnedWhileStopped = FALSE
  /\ wrongTurnInterrupted = FALSE

FeedOffered == FeedExcludesStopped => convStatus = "active"

\* Work feed launches or wakes the daemon pilot.
FeedWake ==
  /\ FeedOffered
  /\ (pilot = "none" \/ (pilot = "parked" /\ resumeGen > parkedGen))
  /\ pilot' = "running"
  /\ respawnedWhileStopped' = (respawnedWhileStopped \/ convStatus = "stopped")
  /\ UNCHANGED <<
       convStatus, resumeGen, parkedGen, turn, nextTurn,
       pendingInterrupt, wrongTurnInterrupted
     >>

\* Running pilot starts a new turn.
StartTurn ==
  /\ pilot = "running"
  /\ turn = 0
  /\ nextTurn < MaxTurn
  /\ turn' = nextTurn + 1
  /\ nextTurn' = nextTurn + 1
  /\ UNCHANGED <<
       convStatus, resumeGen, pilot, parkedGen,
       pendingInterrupt, respawnedWhileStopped, wrongTurnInterrupted
     >>

\* Active turn finishes normally.
EndTurn ==
  /\ pilot = "running"
  /\ turn > 0
  /\ turn' = 0
  /\ UNCHANGED <<
       convStatus, resumeGen, pilot, parkedGen, nextTurn,
       pendingInterrupt, respawnedWhileStopped, wrongTurnInterrupted
     >>

\* User presses Escape during an active turn; server stamps the named turn.
SendEscape ==
  /\ turn > 0
  /\ pendingInterrupt = 0
  /\ pendingInterrupt' = turn
  /\ UNCHANGED <<
       convStatus, resumeGen, pilot, parkedGen, turn, nextTurn,
       respawnedWhileStopped, wrongTurnInterrupted
     >>

\* Daemon delivers Escape to the owned pilot.
DeliverEscape ==
  /\ pendingInterrupt > 0
  /\ pendingInterrupt' = 0
  /\ IF InterruptChecksTurn
       THEN IF pilot = "running" /\ turn = pendingInterrupt
              THEN turn' = 0 /\ UNCHANGED wrongTurnInterrupted
              ELSE UNCHANGED <<turn, wrongTurnInterrupted>>
       ELSE IF pilot = "running" /\ turn > 0
              THEN /\ turn' = 0
                   /\ wrongTurnInterrupted' =
                        (wrongTurnInterrupted \/ turn # pendingInterrupt)
              ELSE UNCHANGED <<turn, wrongTurnInterrupted>>
  /\ UNCHANGED <<
       convStatus, resumeGen, pilot, parkedGen, nextTurn,
       respawnedWhileStopped
     >>

\* Idle pilot parks cleanly.
Park ==
  /\ pilot = "running"
  /\ turn = 0
  /\ pilot' = "parked"
  /\ parkedGen' = resumeGen
  /\ UNCHANGED <<
       convStatus, resumeGen, turn, nextTurn,
       pendingInterrupt, respawnedWhileStopped, wrongTurnInterrupted
     >>

\* Server kills the session; daemon begins closing any live pilot.
Kill ==
  /\ convStatus = "active"
  /\ convStatus' = "stopped"
  /\ pilot' = IF pilot = "running" THEN "stopping" ELSE "none"
  /\ turn' = 0
  /\ UNCHANGED <<
       resumeGen, parkedGen, nextTurn,
       pendingInterrupt, respawnedWhileStopped, wrongTurnInterrupted
     >>

\* Daemon finishes closing a stopping pilot.
FinishStop ==
  /\ pilot = "stopping"
  /\ pilot' = "none"
  /\ UNCHANGED <<
       convStatus, resumeGen, parkedGen, turn, nextTurn,
       pendingInterrupt, respawnedWhileStopped, wrongTurnInterrupted
     >>

\* Decision D27: daemon restart ends every owned run and clears local park state.
DaemonRestart ==
  /\ pilot # "none"
  /\ pilot' = "none"
  /\ parkedGen' = 0
  /\ turn' = 0
  /\ UNCHANGED <<
       convStatus, resumeGen, nextTurn,
       pendingInterrupt, respawnedWhileStopped, wrongTurnInterrupted
     >>

\* Explicit resume revives a stopped session or wakes a parked one.
ExplicitResume ==
  /\ resumeGen < MaxGen
  /\ (convStatus = "stopped" \/ pilot = "parked")
  /\ convStatus' = "active"
  /\ resumeGen' = resumeGen + 1
  /\ UNCHANGED <<
       pilot, parkedGen, turn, nextTurn,
       pendingInterrupt, respawnedWhileStopped, wrongTurnInterrupted
     >>

StoppedAtBound ==
  /\ convStatus = "stopped"
  /\ pilot = "none"
  /\ resumeGen = MaxGen
  /\ pendingInterrupt = 0
  /\ UNCHANGED vars

Next ==
  \/ FeedWake
  \/ StartTurn
  \/ EndTurn
  \/ SendEscape
  \/ DeliverEscape
  \/ Park
  \/ Kill
  \/ FinishStop
  \/ DaemonRestart
  \/ ExplicitResume
  \/ StoppedAtBound

Spec == Init /\ [][Next]_vars

NoRespawnWhileStopped == ~respawnedWhileStopped
InterruptOnlyNamedTurn == ~wrongTurnInterrupted
StoppedHasNoActiveTurn == convStatus = "stopped" => turn = 0
====

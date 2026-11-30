---- MODULE OwnedWorktreeOccupancy ----
EXTENDS Naturals, FiniteSets

CONSTANTS C, E, MaxRetry, MaxBoot,
          EpochSet, PersistLock, RetryStop, ReconcileOnBoot,
          PinRetiring, RetireWaits, ReapersRespectLock, RefuseStale

VARIABLES up, boot, reconciled, disk, lockConv, lockEpochs,
          phase, alive, used, retries, removedLive, staleOpened

vars == <<up, boot, reconciled, disk, lockConv, lockEpochs,
          phase, alive, used, retries, removedLive, staleOpened>>

Phases == {"none", "claimed", "open", "stopping", "unconfirmed", "stuck", "done"}
Tracked == {"open", "stopping", "unconfirmed", "stuck"}

AnyAlive == \E c \in C, e \in E : alive[c][e]

Init ==
  /\ up = TRUE
  /\ boot = 1
  /\ reconciled = TRUE
  /\ disk = "absent"
  /\ lockConv = "none"
  /\ lockEpochs = {}
  /\ phase = [c \in C |-> [e \in E |-> "none"]]
  /\ alive = [c \in C |-> [e \in E |-> FALSE]]
  /\ used = [c \in C |-> [e \in E |-> FALSE]]
  /\ retries = [c \in C |-> [e \in E |-> 0]]
  /\ removedLive = FALSE
  /\ staleOpened = FALSE

Release(c, e) ==
  /\ lockEpochs' = lockEpochs \ {e}
  /\ lockConv' = IF lockEpochs \ {e} = {} /\ disk # "retiring" THEN "none" ELSE lockConv

SetPhase(c, e, p) == phase' = [phase EXCEPT ![c][e] = p]

Claim(c, e) ==
  /\ up /\ reconciled
  /\ ~used[c][e]
  /\ \/ lockConv \in {"none", c} /\ (PinRetiring => disk # "retiring")
     \/ ~PinRetiring /\ disk = "retiring"
  /\ RefuseStale => \A x \in E : used[c][x] => x < e
  /\ staleOpened' = (staleOpened \/ \E x \in E : used[c][x] /\ x > e)
  /\ lockConv' = c
  /\ lockEpochs' = IF EpochSet
                   THEN (IF lockConv = c THEN lockEpochs ELSE {}) \cup {e}
                   ELSE {e}
  /\ used' = [used EXCEPT ![c][e] = TRUE]
  /\ SetPhase(c, e, "claimed")
  /\ disk' = IF disk = "absent" THEN "creating" ELSE disk
  /\ UNCHANGED <<up, boot, reconciled, alive, retries, removedLive>>

CreateDone ==
  /\ up /\ disk = "creating"
  /\ disk' = "present"
  /\ UNCHANGED <<up, boot, reconciled, lockConv, lockEpochs, phase, alive, used, retries, removedLive, staleOpened>>

CreateFail(c, e) ==
  /\ up /\ disk = "creating"
  /\ lockConv = c /\ e \in lockEpochs /\ phase[c][e] = "claimed"
  /\ disk' = "absent"
  /\ Release(c, e)
  /\ SetPhase(c, e, "done")
  /\ UNCHANGED <<up, boot, reconciled, alive, used, retries, removedLive, staleOpened>>

Open(c, e) ==
  /\ up /\ phase[c][e] = "claimed"
  /\ disk \in IF PinRetiring THEN {"present"} ELSE {"present", "retiring"}
  /\ alive' = [alive EXCEPT ![c][e] = TRUE]
  /\ SetPhase(c, e, "open")
  /\ UNCHANGED <<up, boot, reconciled, disk, lockConv, lockEpochs, used, retries, removedLive, staleOpened>>

OpenFail(c, e) ==
  /\ up /\ phase[c][e] = "claimed" /\ disk = "present"
  /\ e \in lockEpochs /\ lockConv = c
  /\ Release(c, e)
  /\ SetPhase(c, e, "done")
  /\ UNCHANGED <<up, boot, reconciled, disk, alive, used, retries, removedLive, staleOpened>>

BeginStop(c, e) ==
  /\ up /\ phase[c][e] = "open"
  /\ SetPhase(c, e, "stopping")
  /\ UNCHANGED <<up, boot, reconciled, disk, lockConv, lockEpochs, alive, used, retries, removedLive, staleOpened>>

KillConfirmed(c, e) ==
  /\ up /\ phase[c][e] = "stopping" /\ alive[c][e]
  /\ alive' = [alive EXCEPT ![c][e] = FALSE]
  /\ SetPhase(c, e, "done")
  /\ Release(c, e)
  /\ UNCHANGED <<up, boot, reconciled, disk, used, retries, removedLive, staleOpened>>

KillUnconfirmed(c, e) ==
  /\ up /\ phase[c][e] = "stopping" /\ alive[c][e]
  /\ retries[c][e] < MaxRetry
  /\ retries' = [retries EXCEPT ![c][e] = @ + 1]
  /\ SetPhase(c, e, "unconfirmed")
  /\ UNCHANGED <<up, boot, reconciled, disk, lockConv, lockEpochs, alive, used, removedLive, staleOpened>>

RetryKill(c, e) ==
  /\ RetryStop
  /\ up /\ phase[c][e] = "unconfirmed" /\ retries[c][e] < MaxRetry
  /\ SetPhase(c, e, "stopping")
  /\ UNCHANGED <<up, boot, reconciled, disk, lockConv, lockEpochs, alive, used, retries, removedLive, staleOpened>>

Escalate(c, e) ==
  /\ RetryStop
  /\ up /\ phase[c][e] = "unconfirmed" /\ retries[c][e] = MaxRetry
  /\ SetPhase(c, e, "stuck")
  /\ UNCHANGED <<up, boot, reconciled, disk, lockConv, lockEpochs, alive, used, retries, removedLive, staleOpened>>

ProcessExits(c, e) ==
  /\ alive[c][e]
  /\ alive' = [alive EXCEPT ![c][e] = FALSE]
  /\ UNCHANGED <<up, boot, reconciled, disk, lockConv, lockEpochs, phase, used, retries, removedLive, staleOpened>>

ObserveGone(c, e) ==
  /\ up /\ phase[c][e] \in Tracked /\ ~alive[c][e]
  /\ SetPhase(c, e, "done")
  /\ Release(c, e)
  /\ UNCHANGED <<up, boot, reconciled, disk, alive, used, retries, removedLive, staleOpened>>

UserDeletes ==
  /\ disk = "present"
  /\ disk' = "absent"
  /\ UNCHANGED <<up, boot, reconciled, lockConv, lockEpochs, phase, alive, used, retries, removedLive, staleOpened>>

Reap ==
  /\ disk = "present"
  /\ ReapersRespectLock => lockConv = "none"
  /\ disk' = "absent"
  /\ removedLive' = (removedLive \/ AnyAlive)
  /\ UNCHANGED <<up, boot, reconciled, lockConv, lockEpochs, phase, alive, used, retries, staleOpened>>

BeginRetire(c) ==
  /\ up /\ reconciled /\ disk = "present"
  /\ lockConv \in {"none", c}
  /\ RetireWaits => lockEpochs = {}
  /\ disk' = "retiring"
  /\ lockConv' = c
  /\ UNCHANGED <<up, boot, reconciled, lockEpochs, phase, alive, used, retries, removedLive, staleOpened>>

FinishRetire ==
  /\ up /\ disk = "retiring"
  /\ disk' = "absent"
  /\ lockConv' = IF lockEpochs = {} THEN "none" ELSE lockConv
  /\ removedLive' = (removedLive \/ AnyAlive)
  /\ UNCHANGED <<up, boot, reconciled, lockEpochs, phase, alive, used, retries, staleOpened>>

Crash ==
  /\ up /\ boot < MaxBoot
  /\ up' = FALSE
  /\ phase' = [c \in C |-> [e \in E |-> "none"]]
  /\ retries' = [c \in C |-> [e \in E |-> 0]]
  /\ lockConv' = IF PersistLock THEN lockConv ELSE "none"
  /\ lockEpochs' = IF PersistLock THEN lockEpochs ELSE {}
  /\ UNCHANGED <<boot, reconciled, disk, alive, used, removedLive, staleOpened>>

Boot ==
  /\ ~up
  /\ up' = TRUE
  /\ boot' = boot + 1
  /\ reconciled' = ~ReconcileOnBoot
  /\ UNCHANGED <<disk, lockConv, lockEpochs, phase, alive, used, retries, removedLive, staleOpened>>

Reconcile ==
  /\ up /\ ~reconciled
  /\ LET live == {e \in lockEpochs : lockConv # "none" /\ alive[lockConv][e]} IN
       /\ lockEpochs' = live
       /\ lockConv' = IF live = {} /\ disk # "retiring" THEN "none" ELSE lockConv
       /\ phase' = [c \in C |-> [e \in E |->
                      IF c = lockConv /\ e \in live THEN "stopping" ELSE phase[c][e]]]
  /\ disk' = IF disk = "creating" THEN "absent" ELSE disk
  /\ reconciled' = TRUE
  /\ UNCHANGED <<up, boot, alive, used, retries, removedLive, staleOpened>>

Next ==
  \/ CreateDone \/ UserDeletes \/ Reap \/ FinishRetire \/ Crash \/ Boot \/ Reconcile
  \/ \E c \in C : BeginRetire(c)
  \/ \E c \in C, e \in E :
       \/ Claim(c, e) \/ CreateFail(c, e) \/ Open(c, e) \/ OpenFail(c, e)
       \/ BeginStop(c, e) \/ KillConfirmed(c, e) \/ KillUnconfirmed(c, e)
       \/ RetryKill(c, e) \/ Escalate(c, e) \/ ProcessExits(c, e) \/ ObserveGone(c, e)

Spec == Init /\ [][Next]_vars

FairSpec == Spec /\ WF_vars(Boot) /\ WF_vars(Reconcile) /\ WF_vars(FinishRetire)
            /\ \A c \in C, e \in E :
                 /\ WF_vars(KillConfirmed(c, e) \/ KillUnconfirmed(c, e))
                 /\ WF_vars(RetryKill(c, e)) /\ WF_vars(Escalate(c, e))
                 /\ WF_vars(ObserveGone(c, e))

TypeOK ==
  /\ disk \in {"absent", "creating", "present", "retiring"}
  /\ lockConv \in C \cup {"none"}
  /\ lockEpochs \subseteq E
  /\ \A c \in C, e \in E : phase[c][e] \in Phases

NoDualConversation ==
  \A c1, c2 \in C : ((\E e \in E : alive[c1][e]) /\ (\E e \in E : alive[c2][e])) => c1 = c2

LockCoversLive ==
  \A c \in C, e \in E : alive[c][e] => lockConv = c

EpochCovered ==
  \A c \in C, e \in E : alive[c][e] => e \in lockEpochs

NoRemoveWhileLive == ~removedLive

NoStaleOpen == ~staleOpened

UnconfirmedSettles ==
  \A c \in C, e \in E :
    phase[c][e] = "unconfirmed" ~> (phase[c][e] \in {"done", "stuck"} \/ ~up)

DeadLockReleased ==
  \A c \in C, e \in E :
    (lockConv = c /\ e \in lockEpochs /\ ~alive[c][e] /\ phase[c][e] # "claimed")
      ~> (e \notin lockEpochs \/ lockConv # c)
====

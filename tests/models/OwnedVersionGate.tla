---- MODULE OwnedVersionGate ----
EXTENDS Naturals

CONSTANTS A, MaxTime, Delay, MaxChanges,
          FromSettlement, PerAgentBackoff, CancelOnStop, ProbeTimeout, BinaryCheck

VARIABLES now, gate, binary, stamp, probedStamp, probedBin, probeStart,
          retryAfter, minNext, changes, stopped, lateSettle, badLaunch

vars == <<now, gate, binary, stamp, probedStamp, probedBin, probeStart,
          retryAfter, minNext, changes, stopped, lateSettle, badLaunch>>

Gates == {"unknown", "probing", "supported", "unsupported", "failed"}
Bins == {"ok", "old", "gone"}

Init ==
  /\ now = 0
  /\ gate = [a \in A |-> "unknown"]
  /\ binary \in [A -> Bins]
  /\ stamp = [a \in A |-> 0]
  /\ probedStamp = [a \in A |-> 0]
  /\ probedBin = [a \in A |-> "ok"]
  /\ probeStart = [a \in A |-> 0]
  /\ retryAfter = [a \in A |-> 0]
  /\ minNext = [a \in A |-> 0]
  /\ changes = 0
  /\ stopped = FALSE
  /\ lateSettle = FALSE
  /\ badLaunch = FALSE

Tick ==
  /\ now < MaxTime
  /\ now' = now + 1
  /\ UNCHANGED <<gate, binary, stamp, probedStamp, probedBin, probeStart,
                 retryAfter, minNext, changes, stopped, lateSettle, badLaunch>>

StartProbe(a) ==
  /\ ~stopped
  /\ gate[a] \in {"unknown", "failed"}
  /\ now >= retryAfter[a]
  /\ gate' = [gate EXCEPT ![a] = "probing"]
  /\ probeStart' = [probeStart EXCEPT ![a] = now]
  /\ probedStamp' = [probedStamp EXCEPT ![a] = stamp[a]]
  /\ probedBin' = [probedBin EXCEPT ![a] = binary[a]]
  /\ UNCHANGED <<now, binary, stamp, retryAfter, minNext, changes, stopped, lateSettle, badLaunch>>

SettleOutcome(a, g) ==
  /\ gate[a] = "probing"
  /\ CancelOnStop => ~stopped
  /\ lateSettle' = (lateSettle \/ stopped)
  /\ gate' = [gate EXCEPT ![a] = g]
  /\ IF g = "failed"
     THEN LET until == (IF FromSettlement THEN now ELSE probeStart[a]) + Delay IN
          /\ retryAfter' = IF PerAgentBackoff
                           THEN [retryAfter EXCEPT ![a] = until]
                           ELSE [x \in A |-> until]
          /\ minNext' = [minNext EXCEPT ![a] = now + Delay]
     ELSE /\ retryAfter' = IF PerAgentBackoff
                           THEN [retryAfter EXCEPT ![a] = 0]
                           ELSE [x \in A |-> 0]
          /\ minNext' = [minNext EXCEPT ![a] = 0]
  /\ UNCHANGED <<now, binary, stamp, probedStamp, probedBin, probeStart, changes, stopped, badLaunch>>

ProbeReturns(a) ==
  \/ probedBin[a] = "ok" /\ SettleOutcome(a, "supported")
  \/ probedBin[a] = "old" /\ SettleOutcome(a, "unsupported")
  \/ SettleOutcome(a, "failed")

ProbeTimesOut(a) ==
  /\ ProbeTimeout
  /\ SettleOutcome(a, "failed")

BinaryChanges(a) ==
  /\ changes < MaxChanges
  /\ binary' \in [A -> Bins]
  /\ \A x \in A \ {a} : binary'[x] = binary[x]
  /\ binary'[a] # binary[a]
  /\ stamp' = [stamp EXCEPT ![a] = @ + 1]
  /\ changes' = changes + 1
  /\ UNCHANGED <<now, gate, probedStamp, probedBin, probeStart, retryAfter, minNext, stopped, lateSettle, badLaunch>>

NoticeChange(a) ==
  /\ ~stopped
  /\ gate[a] \in {"supported", "unsupported", "failed"}
  /\ probedStamp[a] # stamp[a]
  /\ gate' = [gate EXCEPT ![a] = "unknown"]
  /\ retryAfter' = [retryAfter EXCEPT ![a] = 0]
  /\ minNext' = [minNext EXCEPT ![a] = 0]
  /\ UNCHANGED <<now, binary, stamp, probedStamp, probedBin, probeStart, changes, stopped, lateSettle, badLaunch>>

Launch(a) ==
  /\ ~stopped
  /\ gate[a] = "supported"
  /\ BinaryCheck => probedStamp[a] = stamp[a]
  /\ badLaunch' = (badLaunch \/ binary[a] # "ok")
  /\ UNCHANGED <<now, gate, binary, stamp, probedStamp, probedBin, probeStart,
                 retryAfter, minNext, changes, stopped, lateSettle>>

DaemonStop ==
  /\ ~stopped
  /\ stopped' = TRUE
  /\ gate' = IF CancelOnStop
             THEN [a \in A |-> IF gate[a] = "probing" THEN "unknown" ELSE gate[a]]
             ELSE gate
  /\ UNCHANGED <<now, binary, stamp, probedStamp, probedBin, probeStart,
                 retryAfter, minNext, changes, lateSettle, badLaunch>>

Next ==
  \/ Tick \/ DaemonStop
  \/ \E a \in A :
       \/ StartProbe(a) \/ ProbeReturns(a) \/ ProbeTimesOut(a)
       \/ BinaryChanges(a) \/ NoticeChange(a) \/ Launch(a)

Spec == Init /\ [][Next]_vars

FairSpec == Spec /\ \A a \in A : WF_vars(ProbeTimesOut(a))

TypeOK ==
  /\ gate \in [A -> Gates]
  /\ binary \in [A -> Bins]

RespectsBackoff ==
  \A a \in A : gate[a] = "probing" => probeStart[a] >= minNext[a]

BackoffFromSettlement ==
  \A a \in A : gate[a] = "failed" => retryAfter[a] >= minNext[a]

NoSettleAfterStop == ~lateSettle

NoLaunchOnChangedBinary == ~badLaunch

ProbeSettles ==
  \A a \in A : gate[a] = "probing" ~> gate[a] # "probing"
====

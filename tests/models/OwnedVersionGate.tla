---- MODULE OwnedVersionGate ----
EXTENDS Naturals

CONSTANTS A, MaxTime, Delay, Timeout, MaxFails, MaxChanges,
          FromSettlement, PerAgentBackoff, CancelOnStop, BinaryCheck, RetryTimer, Timeouts

VARIABLES now, gate, binary, stamp, probedStamp, probedBin, probeStart,
          retryAfter, minNext, fails, changes, stopped, badLaunch

vars == <<now, gate, binary, stamp, probedStamp, probedBin, probeStart,
          retryAfter, minNext, fails, changes, stopped, badLaunch>>

Gates == {"unknown", "probing", "supported", "unsupported", "failed"}
Bins == {"ok", "old", "gone"}
Horizon == now = MaxTime

Init ==
  /\ now = 0
  /\ gate = [a \in A |-> "unknown"]
  /\ binary = [a \in A |-> "ok"]
  /\ stamp = [a \in A |-> 0]
  /\ probedStamp = [a \in A |-> 0]
  /\ probedBin = [a \in A |-> "ok"]
  /\ probeStart = [a \in A |-> 0]
  /\ retryAfter = [a \in A |-> 0]
  /\ minNext = [a \in A |-> 0]
  /\ fails = [a \in A |-> 0]
  /\ changes = 0
  /\ stopped = FALSE
  /\ badLaunch = FALSE

Tick ==
  /\ now < MaxTime
  /\ now' = now + 1
  /\ UNCHANGED <<gate, binary, stamp, probedStamp, probedBin, probeStart,
                 retryAfter, minNext, fails, changes, stopped, badLaunch>>

StartProbe(a) ==
  /\ ~stopped
  /\ \/ gate[a] = "unknown"
     \/ RetryTimer /\ gate[a] = "failed"
  /\ now >= retryAfter[a] \/ Horizon
  /\ gate' = [gate EXCEPT ![a] = "probing"]
  /\ probeStart' = [probeStart EXCEPT ![a] = now]
  /\ probedStamp' = [probedStamp EXCEPT ![a] = stamp[a]]
  /\ probedBin' = [probedBin EXCEPT ![a] = binary[a]]
  /\ UNCHANGED <<now, binary, stamp, retryAfter, minNext, fails, changes, stopped, badLaunch>>

Settled(a, g) ==
  IF g = "failed"
  THEN LET until == (IF FromSettlement THEN now ELSE probeStart[a]) + Delay IN
       /\ retryAfter' = IF PerAgentBackoff
                        THEN [retryAfter EXCEPT ![a] = until]
                        ELSE [x \in A |-> until]
       /\ minNext' = [minNext EXCEPT ![a] = now + Delay]
       /\ fails' = [fails EXCEPT ![a] = IF @ < MaxFails THEN @ + 1 ELSE @]
  ELSE /\ retryAfter' = IF PerAgentBackoff
                        THEN [retryAfter EXCEPT ![a] = 0]
                        ELSE [x \in A |-> 0]
       /\ minNext' = [minNext EXCEPT ![a] = 0]
       /\ UNCHANGED fails

Settle(a, g) ==
  /\ gate[a] = "probing"
  /\ CancelOnStop => ~stopped
  /\ IF probedStamp[a] # stamp[a]
     THEN /\ gate' = [gate EXCEPT ![a] = "unknown"]
          /\ UNCHANGED <<retryAfter, minNext, fails>>
     ELSE /\ gate' = [gate EXCEPT ![a] = g]
          /\ Settled(a, g)
  /\ UNCHANGED <<now, binary, stamp, probedStamp, probedBin, probeStart, changes, stopped, badLaunch>>

Transient(a) == probedBin[a] = "gone" \/ fails[a] < MaxFails

ProbeSucceeds(a) ==
  \/ probedBin[a] = "ok" /\ Settle(a, "supported")
  \/ probedBin[a] = "old" /\ Settle(a, "unsupported")

ProbeFails(a) ==
  /\ Transient(a)
  /\ Settle(a, "failed")

ProbeTimesOut(a) ==
  /\ Timeouts
  /\ now >= probeStart[a] + Timeout \/ Horizon
  /\ Settle(a, "failed")

LoadFails ==
  /\ ~stopped
  /\ \E a \in A : gate[a] = "probing"
  /\ \A a \in A : gate[a] = "probing" => fails[a] < MaxFails
  /\ gate' = [a \in A |-> IF gate[a] = "probing" THEN "failed" ELSE gate[a]]
  /\ retryAfter' = [a \in A |-> IF gate[a] = "probing" THEN now + Delay ELSE retryAfter[a]]
  /\ minNext' = [a \in A |-> IF gate[a] = "probing" THEN now + Delay ELSE minNext[a]]
  /\ fails' = [a \in A |-> IF gate[a] = "probing" THEN fails[a] + 1 ELSE fails[a]]
  /\ UNCHANGED <<now, binary, stamp, probedStamp, probedBin, probeStart, changes, stopped, badLaunch>>

BinaryChanges(a) ==
  /\ changes < MaxChanges
  /\ binary' \in [A -> Bins]
  /\ \A x \in A \ {a} : binary'[x] = binary[x]
  /\ binary'[a] # binary[a]
  /\ stamp' = [stamp EXCEPT ![a] = @ + 1]
  /\ changes' = changes + 1
  /\ UNCHANGED <<now, gate, probedStamp, probedBin, probeStart, retryAfter, minNext, fails, stopped, badLaunch>>

NoticeChange(a) ==
  /\ ~stopped
  /\ gate[a] \in {"supported", "unsupported", "failed"}
  /\ probedStamp[a] # stamp[a]
  /\ gate' = [gate EXCEPT ![a] = "unknown"]
  /\ retryAfter' = [retryAfter EXCEPT ![a] = 0]
  /\ minNext' = [minNext EXCEPT ![a] = 0]
  /\ fails' = [fails EXCEPT ![a] = 0]
  /\ UNCHANGED <<now, binary, stamp, probedStamp, probedBin, probeStart, changes, stopped, badLaunch>>

Launch(a) ==
  /\ ~stopped
  /\ gate[a] = "supported"
  /\ BinaryCheck => probedStamp[a] = stamp[a]
  /\ badLaunch' = (badLaunch \/ binary[a] # "ok")
  /\ UNCHANGED <<now, gate, binary, stamp, probedStamp, probedBin, probeStart,
                 retryAfter, minNext, fails, changes, stopped>>

DaemonStop ==
  /\ ~stopped
  /\ stopped' = TRUE
  /\ gate' = IF CancelOnStop
             THEN [a \in A |-> IF gate[a] = "probing" THEN "unknown" ELSE gate[a]]
             ELSE gate
  /\ UNCHANGED <<now, binary, stamp, probedStamp, probedBin, probeStart,
                 retryAfter, minNext, fails, changes, badLaunch>>

Next ==
  \/ Tick \/ DaemonStop \/ LoadFails
  \/ \E a \in A :
       \/ StartProbe(a) \/ ProbeSucceeds(a) \/ ProbeFails(a) \/ ProbeTimesOut(a)
       \/ BinaryChanges(a) \/ NoticeChange(a) \/ Launch(a)

Spec == Init /\ [][Next]_vars

HangSpec == Spec /\ WF_vars(Tick)
            /\ \A a \in A : WF_vars(StartProbe(a)) /\ WF_vars(ProbeTimesOut(a))
                            /\ WF_vars(NoticeChange(a))

FairSpec == HangSpec /\ \A a \in A : SF_vars(ProbeSucceeds(a))

TypeOK ==
  /\ gate \in [A -> Gates]
  /\ binary \in [A -> Bins]

RespectsBackoff ==
  \A a \in A : (gate[a] = "probing" /\ probeStart[a] < MaxTime) => probeStart[a] >= minNext[a]

BackoffFromSettlement ==
  \A a \in A : gate[a] = "failed" => retryAfter[a] >= minNext[a]

StoppedQuiet == stopped => \A a \in A : gate[a] # "probing"

NoLaunchOnChangedBinary == ~badLaunch

NotBothFailed == ~(\A a \in A : gate[a] = "failed")

ProbeSettles ==
  \A a \in A : gate[a] = "probing" ~> (gate[a] # "probing" \/ stopped)

FailedRecovers ==
  \A a \in A :
    (gate[a] = "failed" /\ binary[a] = "ok")
      ~> (gate[a] = "supported" \/ stopped \/ binary[a] # "ok")
====

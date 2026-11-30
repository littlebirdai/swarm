---- MODULE OwnedBootRegistration ----
EXTENDS Naturals

CONSTANTS MaxChanges, MaxLosses, MaxBoots,
          MonotonicSeq, RetryOnFailure, DaemonRecheck

VARIABLES snap, sent, seq, boot, msgs, serverSnap, serverSeq,
          changes, losses, regressed, badEnroll

vars == <<snap, sent, seq, boot, msgs, serverSnap, serverSeq,
          changes, losses, regressed, badEnroll>>

Snaps == {"owned", "unsupported", "failed"}

Init ==
  /\ snap \in Snaps
  /\ sent = "none"
  /\ seq = 0
  /\ boot = 1
  /\ msgs = {}
  /\ serverSnap = "none"
  /\ serverSeq = 0
  /\ changes = 0
  /\ losses = 0
  /\ regressed = FALSE
  /\ badEnroll = FALSE

Register ==
  /\ sent # snap
  /\ seq' = seq + 1
  /\ msgs' = msgs \cup {[s |-> seq + 1, v |-> snap]}
  /\ sent' = snap
  /\ UNCHANGED <<snap, boot, serverSnap, serverSeq, changes, losses, regressed, badEnroll>>

Deliver(m) ==
  /\ m \in msgs
  /\ msgs' = msgs \ {m}
  /\ IF MonotonicSeq => m.s > serverSeq
     THEN /\ serverSnap' = m.v
          /\ serverSeq' = m.s
          /\ regressed' = (regressed \/ m.s < serverSeq)
     ELSE UNCHANGED <<serverSnap, serverSeq, regressed>>
  /\ UNCHANGED <<snap, sent, seq, boot, changes, losses, badEnroll>>

Lose(m) ==
  /\ m \in msgs /\ losses < MaxLosses
  /\ msgs' = msgs \ {m}
  /\ losses' = losses + 1
  /\ sent' = IF RetryOnFailure /\ m.s = seq THEN "none" ELSE sent
  /\ UNCHANGED <<snap, seq, boot, serverSnap, serverSeq, changes, regressed, badEnroll>>

Change ==
  /\ changes < MaxChanges
  /\ snap' \in Snaps \ {snap}
  /\ changes' = changes + 1
  /\ UNCHANGED <<sent, seq, boot, msgs, serverSnap, serverSeq, losses, regressed, badEnroll>>

Restart ==
  /\ boot < MaxBoots
  /\ boot' = boot + 1
  /\ snap' \in Snaps
  /\ sent' = "none"
  /\ UNCHANGED <<seq, msgs, serverSnap, serverSeq, changes, losses, regressed, badEnroll>>

Enroll ==
  /\ serverSnap = "owned"
  /\ DaemonRecheck => snap = "owned"
  /\ badEnroll' = (badEnroll \/ snap # "owned")
  /\ UNCHANGED <<snap, sent, seq, boot, msgs, serverSnap, serverSeq, changes, losses, regressed>>

Next ==
  \/ Register \/ Change \/ Restart \/ Enroll
  \/ \E m \in msgs : Deliver(m) \/ Lose(m)

Spec == Init /\ [][Next]_vars

FairSpec == Spec /\ WF_vars(Register) /\ \A s \in 1..(MaxChanges + MaxLosses + MaxBoots + 1), v \in Snaps :
              WF_vars(Deliver([s |-> s, v |-> v]))

NoRegression == ~regressed

NoStaleEnroll == ~badEnroll

ServerConverges == <>[](serverSnap = snap)
====

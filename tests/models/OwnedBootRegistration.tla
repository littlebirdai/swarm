---- MODULE OwnedBootRegistration ----
EXTENDS Naturals, FiniteSets

CONSTANTS D, MaxChanges, MaxLosses, MaxN,
          MonotonicSeq, RetryOnFailure

VARIABLES counter, bno, alive, snap, n, sent, msgs, rowB, rowN, rowV,
          accepted, changes, losses

vars == <<counter, bno, alive, snap, n, sent, msgs, rowB, rowN, rowV,
          accepted, changes, losses>>

Settled == {"owned", "unsupported", "failed"}
Statuses == Settled \cup {"probing"}
Newer(b1, n1, b2, n2) == b1 > b2 \/ (b1 = b2 /\ n1 > n2)
Msgs == [d : D, b : 1..Cardinality(D), n : 1..MaxN, v : Statuses]

Init ==
  /\ counter = 0
  /\ bno = [d \in D |-> 0]
  /\ alive = [d \in D |-> FALSE]
  /\ snap = [d \in D |-> "probing"]
  /\ n = [d \in D |-> 0]
  /\ sent = [d \in D |-> "none"]
  /\ msgs = {}
  /\ rowB = 0
  /\ rowN = 0
  /\ rowV = "none"
  /\ accepted = {}
  /\ changes = 0
  /\ losses = 0

StartBoot(d) ==
  /\ bno[d] = 0
  /\ counter' = counter + 1
  /\ bno' = [bno EXCEPT ![d] = counter + 1]
  /\ alive' = [alive EXCEPT ![d] = TRUE]
  /\ UNCHANGED <<snap, n, sent, msgs, rowB, rowN, rowV, accepted, changes, losses>>

Register(d) ==
  /\ alive[d] /\ bno[d] > 0
  /\ sent[d] # snap[d]
  /\ n[d] < MaxN
  /\ n' = [n EXCEPT ![d] = @ + 1]
  /\ msgs' = msgs \cup {[d |-> d, b |-> bno[d], n |-> n[d] + 1, v |-> snap[d]]}
  /\ sent' = [sent EXCEPT ![d] = snap[d]]
  /\ UNCHANGED <<counter, bno, alive, snap, rowB, rowN, rowV, accepted, changes, losses>>

ProbeSettles(d) ==
  /\ alive[d] /\ snap[d] = "probing"
  /\ snap' \in [D -> Statuses]
  /\ snap'[d] \in Settled
  /\ \A x \in D \ {d} : snap'[x] = snap[x]
  /\ UNCHANGED <<counter, bno, alive, n, sent, msgs, rowB, rowN, rowV, accepted, changes, losses>>

Change(d) ==
  /\ alive[d] /\ snap[d] \in Settled /\ changes < MaxChanges
  /\ snap' \in [D -> Statuses]
  /\ snap'[d] \in Settled \ {snap[d]}
  /\ \A x \in D \ {d} : snap'[x] = snap[x]
  /\ changes' = changes + 1
  /\ UNCHANGED <<counter, bno, alive, n, sent, msgs, rowB, rowN, rowV, accepted, losses>>

Deliver(m) ==
  /\ m \in msgs
  /\ msgs' = msgs \ {m}
  /\ IF ~MonotonicSeq \/ Newer(m.b, m.n, rowB, rowN)
     THEN /\ rowB' = m.b /\ rowN' = m.n /\ rowV' = m.v
          /\ accepted' = accepted \cup {m.d}
          /\ UNCHANGED alive
     ELSE /\ UNCHANGED <<rowB, rowN, rowV, accepted>>
          /\ alive' = IF m.b < rowB
                      THEN [alive EXCEPT ![m.d] = FALSE]
                      ELSE alive
  /\ UNCHANGED <<counter, bno, snap, n, sent, changes, losses>>

Lose(m) ==
  /\ m \in msgs /\ losses < MaxLosses
  /\ msgs' = msgs \ {m}
  /\ losses' = losses + 1
  /\ sent' = IF RetryOnFailure /\ m.b = bno[m.d] /\ m.n = n[m.d]
             THEN [sent EXCEPT ![m.d] = "none"]
             ELSE sent
  /\ UNCHANGED <<counter, bno, alive, snap, n, rowB, rowN, rowV, accepted, changes>>

Next ==
  \/ \E d \in D : StartBoot(d) \/ Register(d) \/ ProbeSettles(d) \/ Change(d)
  \/ \E m \in msgs : Deliver(m) \/ Lose(m)

Spec == Init /\ [][Next]_vars

FairSpec == Spec
  /\ \A d \in D : WF_vars(Register(d)) /\ WF_vars(ProbeSettles(d))
  /\ \A m \in Msgs : WF_vars(Deliver(m))

Newest == CHOOSE d \in D : bno[d] = counter

RowFromNewestBoot ==
  (counter > 0 /\ Newest \in accepted) => rowB = counter

ServerConverges ==
  <>[](counter > 0 => (rowB = counter /\ rowV = snap[Newest]))
====

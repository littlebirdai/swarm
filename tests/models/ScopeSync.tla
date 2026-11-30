---- MODULE ScopeSync ----
(* Interest-scope sync: refill of one scope from a paged snapshot, with the
   server positions assigned asynchronously by the sync outbox drain.

   Server: two rows r1, r2 that move between scope A (the scope this client
   follows) and scope B, or are deleted (X). A write that changes a row's
   membership in A opens a pending outbox slot for A; the drain assigns the
   next position later and moves the row's coalesced action to it. Retention
   can raise the floor to the head and drop the actions below it.

   Client: one scope machine (owned by the sync host) and two windows w1, w2.
   The host requests page 0 (row r1, anchor = head), page 1 (row r2), and
   then the settle read: the range of actions above the anchor plus every
   pending outbox slot of the scope, read in one transaction. Replies are in
   flight and can arrive late, after a restart, after a failover or after a
   sign-out. A settle commit prunes held rows that the composed membership
   does not hold, persists the result with the cursor in one disk write, and
   replicates it to the follower. The follower applies replicated removals
   with its own protections. Local unsent writes (dirty rows) are protected.
   Window w1 can open r1's detail; a removed open parent keeps its detail
   marked "deleted" until the window closes it.

   Environment events (moves, deletes, retention, revocation, failover,
   reload, sign-out, eviction, resubscription, transient failures, local
   writes) share one budget, so every behavior becomes quiet and the
   liveness property can be checked with fairness on the protocol steps.

   Each CONSTANT is one guard. A configuration that sets one guard to FALSE
   must produce the counterexample named in expectations.json. *)
EXTENDS Integers, FiniteSets

CONSTANTS FenceAttempts,    \* accept a reply only for the current attempt
          IncludePending,   \* the settle read includes pending outbox slots
          RestartOnFloor,   \* a floor above the anchor restarts the refill
          PersistPrune,     \* a prune is written to disk with the cursor
          ReplicateRemoval, \* a prune is replicated to followers
          FollowerProtects, \* a follower skips removal of its dirty rows
          ProtectDirty,     \* the host skips removal of its dirty rows
          KeepOpenDetail,   \* a removed open parent keeps a marked detail
          EpochFence,       \* accept a reply only for the current account
          PurgePinned,      \* revocation purges open details too
          BreakerCools,     \* the circuit breaker closes after a cooldown
          MaxFail,          \* consecutive failures that open the breaker
          Budget            \* number of environment events

Rows == {"r1", "r2"}
Windows == {"w1", "w2"}
Order == <<"r1", "r2">>
Other(w) == IF w = "w1" THEN "w2" ELSE "w1"

VARIABLES
  home, pend, logPos, logUp, head, floor, access, budget,
  st, att, acct, anchor, nextPage, seen, fails, net,
  host, held, dirty, deferred, wcur, disk, diskDef, diskCur, repOps, repCur,
  openR1, detR1, markR1, badSettle

server == <<home, pend, logPos, logUp, head, floor, access>>
machine == <<st, att, acct, anchor, nextPage, seen, fails>>
stores == <<host, held, dirty, deferred, wcur, disk, diskDef, diskCur, repOps, repCur>>
detail == <<openR1, detR1, markR1>>
vars == <<server, budget, machine, net, stores, detail, badSettle>>

NoRows == [r \in Rows |-> FALSE]
NoOps == [r \in Rows |-> "none"]
InA(r) == home[r] = "A"

Init ==
  /\ home = [r \in Rows |-> "A"]
  /\ pend = NoRows
  /\ logPos = [r \in Rows |-> 0]
  /\ logUp = NoRows
  /\ head = 1
  /\ floor = 1
  /\ access = TRUE
  /\ budget = Budget
  /\ st = "refilling"
  /\ att = 1
  /\ acct = 0
  /\ anchor = 0
  /\ nextPage = 0
  /\ seen = NoRows
  /\ fails = 0
  /\ net = {}
  /\ host = "w1"
  /\ held = [w \in Windows |-> NoRows]
  /\ dirty = [w \in Windows |-> NoRows]
  /\ deferred = [w \in Windows |-> NoRows]
  /\ wcur = [w \in Windows |-> -1]
  /\ disk = NoRows
  /\ diskDef = NoRows
  /\ diskCur = -1
  /\ repOps = NoOps
  /\ repCur = -1
  /\ openR1 = FALSE
  /\ detR1 = FALSE
  /\ markR1 = "none"
  /\ badSettle = FALSE

Spend == budget > 0 /\ budget' = budget - 1

(* Detail of r1 on w1 when window w changes whether it holds r1. *)
DetailStep(w, has) ==
  IF w = "w1" /\ held["w1"]["r1"] /\ ~has THEN
    IF openR1 THEN
      /\ markR1' = IF KeepOpenDetail THEN "deleted" ELSE markR1
      /\ UNCHANGED <<openR1, detR1>>
    ELSE
      /\ detR1' = FALSE
      /\ UNCHANGED <<openR1, markR1>>
  ELSE IF w = "w1" /\ ~held["w1"]["r1"] /\ has THEN
    /\ markR1' = "none"
    /\ UNCHANGED <<openR1, detR1>>
  ELSE UNCHANGED detail

(* The host sends its committed change to the follower. `want` is the
   authoritative decision per row, not what the host kept: a row the host
   keeps for its own unsent write is still removed on the follower, which
   applies its own protections. Later operations on a row replace earlier
   ones; the follower applies them in one step. *)
Replicate(want, removedOk, cur) ==
  /\ repOps' = [r \in Rows |->
       IF want[r] = "up" THEN "up"
       ELSE IF want[r] = "rm" /\ removedOk[r] THEN "rm"
       ELSE repOps[r]]
  /\ repCur' = cur

Restart ==
  /\ st' = "refilling"
  /\ att' = att + 1
  /\ anchor' = 0
  /\ nextPage' = 0
  /\ seen' = NoRows
  /\ fails' = 0

FullSnapshotTo(w) ==
  /\ repOps' = [r \in Rows |-> IF held[w][r] /\ ~deferred[w][r] THEN "up" ELSE "rm"]
  /\ repCur' = wcur[w]

(* ---------------- Server and environment ---------------- *)

Move(r) ==
  /\ home[r] \in {"A", "B"}
  /\ Spend
  /\ home' = [home EXCEPT ![r] = IF @ = "A" THEN "B" ELSE "A"]
  /\ pend' = [pend EXCEPT ![r] = TRUE]
  /\ UNCHANGED <<logPos, logUp, head, floor, access, machine, net, stores, detail, badSettle>>

Delete(r) ==
  /\ home[r] \in {"A", "B"}
  /\ Spend
  /\ home' = [home EXCEPT ![r] = "X"]
  /\ pend' = [pend EXCEPT ![r] = @ \/ home[r] = "A"]
  /\ UNCHANGED <<logPos, logUp, head, floor, access, machine, net, stores, detail, badSettle>>

Drain(r) ==
  /\ pend[r]
  /\ head' = head + 1
  /\ logPos' = [logPos EXCEPT ![r] = head + 1]
  /\ logUp' = [logUp EXCEPT ![r] = InA(r)]
  /\ pend' = [pend EXCEPT ![r] = FALSE]
  /\ UNCHANGED <<home, floor, access, budget, machine, net, stores, detail, badSettle>>

Retention ==
  /\ floor < head
  /\ Spend
  /\ floor' = head
  /\ logPos' = [r \in Rows |-> 0]
  /\ UNCHANGED <<home, pend, logUp, head, access, machine, net, stores, detail, badSettle>>

Revoke ==
  /\ access
  /\ Spend
  /\ access' = FALSE
  /\ UNCHANGED <<home, pend, logPos, logUp, head, floor, machine, net, stores, detail, badSettle>>

(* ---------------- Requests: the server reads now, the reply arrives later ---------------- *)

Mine(m) == m.att = att /\ m.acct = acct /\ m.win = host
Outstanding == \E m \in net : Mine(m)
Refused == ~access \/ acct = 1

Reply(k, idx, val, h, act, nh, truth, resync, rev, fail) ==
  [k |-> k, att |-> att, acct |-> acct, win |-> host, idx |-> idx, val |-> val,
   h |-> h, act |-> act, nh |-> nh, truth |-> truth, resync |-> resync,
   rev |-> rev, fail |-> fail]

RequestPage ==
  /\ st = "refilling"
  /\ nextPage < 2
  /\ ~Outstanding
  /\ Cardinality(net) < 2
  /\ \E fail \in BOOLEAN :
       /\ (fail => Spend)
       /\ (~fail => UNCHANGED budget)
       /\ net' = net \cup {Reply("page", nextPage,
             InA(Order[nextPage + 1]) /\ ~Refused,
             IF nextPage = 0 THEN head ELSE 0,
             NoOps, 0, NoRows, FALSE, Refused, fail /\ ~Refused)}
  /\ UNCHANGED <<server, machine, stores, detail, badSettle>>

SettleAct ==
  [r \in Rows |->
     IF IncludePending /\ pend[r] THEN (IF InA(r) THEN "up" ELSE "del")
     ELSE IF logPos[r] > anchor THEN (IF logUp[r] THEN "up" ELSE "del")
     ELSE "none"]

RequestSettle ==
  /\ st = "refilling"
  /\ nextPage = 2
  /\ ~Outstanding
  /\ Cardinality(net) < 2
  /\ \E fail \in BOOLEAN :
       /\ (fail => Spend)
       /\ (~fail => UNCHANGED budget)
       /\ net' = net \cup {Reply("settle", 2, FALSE, anchor,
             IF Refused THEN NoOps ELSE SettleAct,
             IF Refused THEN 0 ELSE head,
             IF Refused THEN NoRows ELSE [r \in Rows |-> InA(r)],
             floor > anchor /\ ~Refused, Refused, fail /\ ~Refused)}
  /\ UNCHANGED <<server, machine, stores, detail, badSettle>>

(* ---------------- Client: receive a reply ---------------- *)

Fresh(m) ==
  /\ (FenceAttempts => m.att = att)
  /\ (EpochFence => m.acct = acct)
  /\ m.win = host
  /\ st = "refilling"
  /\ IF m.k = "page" THEN m.idx = nextPage ELSE nextPage = 2

Purge ==
  /\ st' = "revoked"
  /\ held' = [w \in Windows |-> NoRows]
  /\ dirty' = [w \in Windows |-> NoRows]
  /\ deferred' = [w \in Windows |-> NoRows]
  /\ wcur' = [w \in Windows |-> -1]
  /\ disk' = NoRows
  /\ diskDef' = NoRows
  /\ diskCur' = -1
  /\ repOps' = NoOps
  /\ repCur' = -1
  /\ IF PurgePinned THEN
       /\ openR1' = FALSE /\ detR1' = FALSE /\ markR1' = "none"
     ELSE
       /\ detR1' = (detR1 /\ openR1)
       /\ markR1' = IF detR1 /\ openR1 THEN "deleted" ELSE "none"
       /\ UNCHANGED openR1
  /\ UNCHANGED <<host, att, acct, anchor, nextPage, seen, fails>>

Failed ==
  /\ fails' = fails + 1
  /\ st' = IF fails + 1 >= MaxFail THEN "breaker" ELSE st
  /\ UNCHANGED <<att, acct, anchor, nextPage, seen, stores, detail>>

ApplyPage(m, w) ==
  LET r == Order[m.idx + 1]
      newHeld == [held[w] EXCEPT ![r] = @ \/ m.val]
  IN
  /\ anchor' = IF m.idx = 0 THEN m.h ELSE anchor
  /\ seen' = [seen EXCEPT ![r] = m.val]
  /\ nextPage' = nextPage + 1
  /\ fails' = 0
  /\ held' = [held EXCEPT ![w] = newHeld]
  /\ deferred' = [deferred EXCEPT ![w][r] = @ /\ ~m.val]
  /\ IF w = host THEN
       /\ disk' = [disk EXCEPT ![r] = @ \/ m.val]
       /\ diskDef' = deferred'[w]
       /\ Replicate([x \in Rows |-> IF x = r /\ m.val THEN "up" ELSE "none"],
                     NoRows, repCur)
     ELSE UNCHANGED <<disk, diskDef, repOps, repCur>>
  /\ DetailStep(w, newHeld["r1"])
  /\ UNCHANGED <<st, att, acct, host, dirty, wcur, diskCur>>

ApplySettle(m, w) ==
  LET final == [r \in Rows |->
                  IF m.act[r] = "up" THEN TRUE
                  ELSE IF m.act[r] = "del" THEN FALSE
                  ELSE seen[r]]
      keep(r) == ProtectDirty /\ dirty[w][r] /\ held[w][r]
      newHeld == [r \in Rows |-> final[r] \/ keep(r)]
      byDelete == [r \in Rows |-> m.act[r] = "del"]
      removedOk == [r \in Rows |-> byDelete[r] \/ ReplicateRemoval]
  IN
  /\ badSettle' = (badSettle \/ \E r \in Rows : final[r] # m.truth[r])
  /\ held' = [held EXCEPT ![w] = newHeld]
  /\ deferred' = [deferred EXCEPT ![w] = [r \in Rows |-> ~final[r] /\ keep(r)]]
  /\ wcur' = [wcur EXCEPT ![w] = m.nh]
  /\ st' = "live"
  /\ IF w = host THEN
       /\ disk' = [r \in Rows |->
                    IF newHeld[r] THEN TRUE
                    ELSE IF byDelete[r] \/ PersistPrune THEN FALSE
                    ELSE disk[r]]
       /\ diskDef' = deferred'[w]
       /\ diskCur' = m.nh
       /\ Replicate([r \in Rows |-> IF final[r] THEN "up"
                       ELSE IF ~final[r] /\ held[w][r] THEN "rm" ELSE "none"],
                     removedOk, m.nh)
     ELSE UNCHANGED <<disk, diskDef, diskCur, repOps, repCur>>
  /\ DetailStep(w, newHeld["r1"])
  /\ UNCHANGED <<att, acct, anchor, nextPage, seen, fails, host, dirty>>

Receive ==
  \E m \in net :
    /\ net' = net \ {m}
    /\ IF ~Fresh(m) THEN UNCHANGED <<machine, stores, detail, badSettle>>
       ELSE LET w == host IN
       IF m.rev THEN Purge /\ UNCHANGED badSettle
       ELSE IF m.fail THEN Failed /\ UNCHANGED badSettle
       ELSE IF m.k = "page" THEN ApplyPage(m, w) /\ UNCHANGED badSettle
       ELSE IF m.resync /\ RestartOnFloor THEN
         Restart /\ UNCHANGED <<acct, stores, detail, badSettle>>
       ELSE ApplySettle(m, w)
  /\ UNCHANGED <<server, budget>>

(* ---------------- Client: live catch-up from the cursor ---------------- *)

CatchUp ==
  /\ st = "live"
  /\ wcur[host] < head
  /\ IF Refused THEN Purge /\ UNCHANGED <<server, budget, net, badSettle>>
     ELSE IF floor > wcur[host] THEN
       Restart /\ UNCHANGED <<server, budget, acct, net, stores, detail, badSettle>>
     ELSE
       LET act(r) == IF logPos[r] > wcur[host]
                       THEN (IF logUp[r] THEN "up" ELSE "del") ELSE "none"
           keep(r) == ProtectDirty /\ dirty[host][r] /\ held[host][r]
           newHeld == [r \in Rows |->
                         IF act(r) = "up" THEN TRUE
                         ELSE IF act(r) = "del" THEN keep(r)
                         ELSE held[host][r]]
       IN
       /\ held' = [held EXCEPT ![host] = newHeld]
       /\ deferred' = [deferred EXCEPT ![host] = [r \in Rows |->
                         IF act(r) = "up" THEN FALSE
                         ELSE IF act(r) = "del" THEN keep(r)
                         ELSE deferred[host][r]]]
       /\ wcur' = [wcur EXCEPT ![host] = head]
       /\ disk' = [r \in Rows |-> IF act(r) = "none" THEN disk[r] ELSE newHeld[r]]
       /\ diskDef' = deferred'[host]
       /\ diskCur' = head
       /\ Replicate([r \in Rows |-> IF act(r) = "up" THEN "up"
                       ELSE IF act(r) = "del" THEN "rm" ELSE "none"],
                     [r \in Rows |-> TRUE], head)
       /\ DetailStep(host, newHeld["r1"])
       /\ UNCHANGED <<server, budget, machine, net, host, dirty, badSettle>>

(* ---------------- Follower ---------------- *)

FollowerApply ==
  LET f == Other(host)
      newHeld == [r \in Rows |->
                    IF repOps[r] = "up" THEN TRUE
                    ELSE IF repOps[r] = "rm" THEN
                      FollowerProtects /\ dirty[f][r] /\ held[f][r]
                    ELSE held[f][r]]
  IN
  /\ repOps # NoOps \/ wcur[f] # repCur
  /\ held' = [held EXCEPT ![f] = newHeld]
  /\ deferred' = [deferred EXCEPT ![f] = [r \in Rows |->
                    IF repOps[r] = "up" THEN FALSE
                    ELSE IF repOps[r] = "rm" THEN newHeld[r]
                    ELSE deferred[f][r]]]
  /\ wcur' = [wcur EXCEPT ![f] = repCur]
  /\ repOps' = NoOps
  /\ DetailStep(f, newHeld["r1"])
  /\ UNCHANGED <<server, budget, machine, net, host, dirty, disk, diskDef, diskCur, repCur, badSettle>>

(* ---------------- Windows, accounts and roles ---------------- *)

LocalWrite(w, r) ==
  /\ acct = 0
  /\ st # "revoked"
  /\ held[w][r]
  /\ ~dirty[w][r]
  /\ Spend
  /\ dirty' = [dirty EXCEPT ![w][r] = TRUE]
  /\ UNCHANGED <<server, machine, net, host, held, deferred, wcur, disk, diskDef, diskCur, repOps, repCur, detail, badSettle>>

(* The write settles and its protection clears. A removal deferred for it
   now applies; a later upsert already cancelled the deferral. *)
Ack(w, r) ==
  LET newHeld == [held[w] EXCEPT ![r] = @ /\ ~deferred[w][r]] IN
  /\ dirty[w][r]
  /\ dirty' = [dirty EXCEPT ![w][r] = FALSE]
  /\ held' = [held EXCEPT ![w] = newHeld]
  /\ deferred' = [deferred EXCEPT ![w][r] = FALSE]
  /\ IF w = host THEN
       /\ disk' = [disk EXCEPT ![r] = newHeld[r]]
       /\ diskDef' = deferred'[w]
     ELSE UNCHANGED <<disk, diskDef>>
  /\ DetailStep(w, newHeld["r1"])
  /\ UNCHANGED <<server, budget, machine, net, host, wcur, diskCur, repOps, repCur, badSettle>>

Open ==
  /\ held["w1"]["r1"]
  /\ ~openR1
  /\ openR1' = TRUE
  /\ detR1' = TRUE
  /\ markR1' = "none"
  /\ UNCHANGED <<server, budget, machine, net, stores, badSettle>>

Close ==
  /\ openR1
  /\ openR1' = FALSE
  /\ detR1' = FALSE
  /\ markR1' = "none"
  /\ UNCHANGED <<server, budget, machine, net, stores, badSettle>>

(* The host loses its lock; the other window is promoted. The promoted window
   continues from its replicated cursor, or refills when it has none or the
   floor passed it. The demoted window resyncs from the new host. *)
Failover ==
  LET f == Other(host) IN
  /\ acct = 0
  /\ Spend
  /\ host' = f
  /\ FullSnapshotTo(f)
  /\ IF st \in {"refilling", "live", "breaker"} THEN
       IF wcur[f] = -1 \/ floor > wcur[f] THEN Restart
       ELSE /\ st' = "live" /\ att' = att + 1
            /\ UNCHANGED <<anchor, nextPage, seen, fails>>
     ELSE UNCHANGED <<st, att, anchor, nextPage, seen, fails>>
  /\ UNCHANGED <<server, acct, net, held, dirty, deferred, wcur, disk, diskDef, diskCur, detail, badSettle>>

(* The host window reloads: memory comes back from disk, the in-flight
   attempt is abandoned, and the follower resyncs from the reloaded host. *)
Reload ==
  /\ acct = 0
  /\ Spend
  /\ held' = [held EXCEPT ![host] = disk]
  /\ deferred' = [deferred EXCEPT ![host] = diskDef]
  /\ wcur' = [wcur EXCEPT ![host] = diskCur]
  /\ repOps' = [r \in Rows |-> IF disk[r] /\ ~diskDef[r] THEN "up" ELSE "rm"]
  /\ repCur' = diskCur
  /\ IF host = "w1" THEN /\ openR1' = FALSE /\ detR1' = FALSE /\ markR1' = "none"
     ELSE UNCHANGED detail
  /\ IF st \in {"refilling", "live", "breaker"} THEN
       IF diskCur = -1 \/ floor > diskCur THEN Restart
       ELSE /\ st' = "live" /\ att' = att + 1
            /\ UNCHANGED <<anchor, nextPage, seen, fails>>
     ELSE UNCHANGED <<st, att, anchor, nextPage, seen, fails>>
  /\ UNCHANGED <<server, acct, net, host, dirty, disk, diskDef, diskCur, badSettle>>

(* Sign-out clears every window and the disk. The next account (who cannot
   read A) starts its own attempt numbering and asks for A once. *)
SignOut ==
  /\ acct = 0
  /\ Spend
  /\ acct' = 1
  /\ st' = "refilling"
  /\ att' = 1
  /\ anchor' = 0
  /\ nextPage' = 0
  /\ seen' = NoRows
  /\ fails' = 0
  /\ held' = [w \in Windows |-> NoRows]
  /\ dirty' = [w \in Windows |-> NoRows]
  /\ deferred' = [w \in Windows |-> NoRows]
  /\ wcur' = [w \in Windows |-> -1]
  /\ disk' = NoRows
  /\ diskDef' = NoRows
  /\ diskCur' = -1
  /\ repOps' = NoOps
  /\ repCur' = -1
  /\ openR1' = FALSE /\ detR1' = FALSE /\ markR1' = "none"
  /\ UNCHANGED <<server, net, host, badSettle>>

Evict ==
  LET newHeld == [r \in Rows |-> dirty[host][r] /\ held[host][r]] IN
  /\ acct = 0
  /\ st \in {"refilling", "live", "breaker"}
  /\ ~openR1
  /\ Spend
  /\ st' = "evicted"
  /\ att' = att + 1
  /\ held' = [held EXCEPT ![host] = newHeld]
  /\ wcur' = [w \in Windows |-> -1]
  /\ disk' = newHeld
  /\ diskCur' = -1
  /\ Replicate([r \in Rows |-> IF held[host][r] /\ ~newHeld[r] THEN "rm" ELSE "none"],
                [r \in Rows |-> TRUE], -1)
  /\ DetailStep(host, newHeld["r1"])
  /\ UNCHANGED <<server, acct, anchor, nextPage, seen, fails, net, host, dirty, deferred, diskDef, badSettle>>

Resubscribe ==
  /\ st = "evicted"
  /\ Spend
  /\ Restart
  /\ UNCHANGED <<server, acct, net, stores, detail, badSettle>>

Cooldown ==
  /\ st = "breaker"
  /\ BreakerCools
  /\ st' = "refilling"
  /\ fails' = 0
  /\ UNCHANGED <<server, budget, att, acct, anchor, nextPage, seen, net, stores, detail, badSettle>>

Protocol ==
  \/ \E r \in Rows : Drain(r)
  \/ RequestPage
  \/ RequestSettle
  \/ Receive
  \/ CatchUp
  \/ FollowerApply
  \/ \E w \in Windows, r \in Rows : Ack(w, r)
  \/ Cooldown

Environment ==
  \/ \E r \in Rows : Move(r) \/ Delete(r)
  \/ Retention
  \/ Revoke
  \/ \E w \in Windows, r \in Rows : LocalWrite(w, r)
  \/ Open
  \/ Close
  \/ Failover
  \/ Reload
  \/ SignOut
  \/ Evict
  \/ Resubscribe

Next == Protocol \/ Environment

Fairness ==
  /\ \A r \in Rows : WF_vars(Drain(r))
  /\ WF_vars(RequestPage)
  /\ WF_vars(RequestSettle)
  /\ WF_vars(Receive)
  /\ WF_vars(CatchUp)
  /\ WF_vars(FollowerApply)
  /\ \A w \in Windows, r \in Rows : WF_vars(Ack(w, r))
  /\ WF_vars(Cooldown)
  /\ WF_vars(Close)

Spec == Init /\ [][Next]_vars
LiveSpec == Spec /\ Fairness

(* ---------------- Rules ---------------- *)

F == Other(host)
Quiet == st = "live" /\ wcur[host] = head /\ \A r \in Rows : ~pend[r]

(* A settle commit holds exactly the rows the server held in A when the
   settle read ran. *)
RefillExact == ~badSettle

(* A caught-up live scope with no pending slots holds exactly the server's
   rows, except rows with an unsent local write. *)
LiveExact ==
  Quiet => \A r \in Rows : ~dirty[host][r] => (held[host][r] <=> InA(r))

(* After replication settles, the follower holds what the host holds. *)
FollowerSynced ==
  (Quiet /\ repOps = NoOps) =>
    \A r \in Rows : (~dirty[F][r] /\ ~dirty[host][r]) => (held[F][r] <=> held[host][r])

NoLostLocalWrites == \A w \in Windows, r \in Rows : dirty[w][r] => held[w][r]

NoCrossAccount ==
  acct = 1 => (\A w \in Windows, r \in Rows : ~held[w][r]) /\ (\A r \in Rows : ~disk[r])

DetailHonest ==
  /\ (detR1 /\ ~held["w1"]["r1"]) => (openR1 /\ markR1 = "deleted")
  /\ markR1 = "deleted" => (detR1 /\ openR1 /\ ~held["w1"]["r1"])

RevokedGone ==
  st = "revoked" =>
    /\ \A w \in Windows, r \in Rows : ~held[w][r]
    /\ \A r \in Rows : ~disk[r]
    /\ ~detR1

Settled ==
  \/ st \in {"evicted", "revoked"}
  \/ /\ Quiet
     /\ repOps = NoOps
     /\ wcur[F] = repCur
     /\ \A w \in Windows, r \in Rows : ~dirty[w][r] /\ (held[w][r] <=> InA(r))

Converges == <>[]Settled
====

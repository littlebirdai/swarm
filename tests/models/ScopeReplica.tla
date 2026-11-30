---- MODULE ScopeReplica ----
(* Interest-scope sync, part 2: the client stores of one followed scope A
   across two windows, the disk, protections and roles. A host commit is the
   exact read that ScopeSync.tla proves (RefillExact), taken here as one
   atomic step; `ver` counts server writes, and `wcur` is the version a
   window's store reflects.

   The host commits each change as "up", "del" (a delete from the log or the
   settle read) or "prune" (absent from a settle composition), persists it
   with its cursor in one disk write, and replicates the authoritative
   decision. A removal that hits a dirty row is deferred and persisted with
   the row; the ack (accepted or rejected write) applies it. The follower
   applies replicated operations with its own protections. A revocation
   purges every window, open details included. A promoted window applies a
   persisted revocation before it serves, and otherwise adopts the scope
   from disk without writing. Window w1 can open r1's detail; a removed open
   parent keeps its detail, marked "probing" until a byIds probe answers
   "deleted" or "moved", until the window closes it. Eviction keeps an open
   row with no mark.

   Each guard CONSTANT, set to FALSE, must give the counterexample named in
   expectations.json. *)
EXTENDS Integers

CONSTANTS PersistPrune,            \* a prune is written to disk with the cursor
          ReplicateRemoval,        \* a prune is replicated to the follower
          FollowerProtects,        \* the follower defers removal of a dirty row
          ProtectDirty,            \* the host defers removal of a dirty row
          ProbeFence,              \* a probe answer applies only to the removal that sent it
          FollowerPurgesPinned,    \* a replicated revocation drops open details
          PromoteAppliesTombstone, \* a promoted window applies a persisted revocation
          Budget                   \* number of environment events

Rows == {"r1", "r2"}
Windows == {"w1", "w2"}
Other(w) == IF w = "w1" THEN "w2" ELSE "w1"

VARIABLES
  home, ver, access, budget, st,
  host, held, dirty, deferred, wcur, disk, diskDef, diskCur, repOps, repCur,
  openR1, detR1, markR1, probe

server == <<home, ver, access>>
stores == <<host, held, dirty, deferred, wcur, disk, diskDef, diskCur, repOps, repCur>>
detail == <<openR1, detR1, markR1, probe>>
vars == <<server, budget, st, stores, detail>>

NoRows == [r \in Rows |-> FALSE]
NoOps == [r \in Rows |-> "none"]
InA(r) == home[r] = "A"

Init ==
  /\ home = [r \in Rows |-> "A"]
  /\ ver = 0
  /\ access = TRUE
  /\ budget = Budget
  /\ st = "live"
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
  /\ probe = "none"

Spend == budget > 0 /\ budget' = budget - 1

(* The outbox is one table per origin and account, so an unsent write of
   any window protects the row on every window. *)
Prot(r) == \E w \in Windows : dirty[w][r]
Pinned(w, r) == w = "w1" /\ r = "r1" /\ openR1

(* Detail of r1 on w1 when window w changes whether it holds r1. Removing an
   open parent sends a single-id byIds probe and marks the detail "probing"
   until the answer arrives. *)
DetailStep(w, has) ==
  IF w = "w1" /\ held["w1"]["r1"] /\ ~has THEN
    IF openR1 THEN
      /\ markR1' = "probing"
      /\ probe' = "sent"
      /\ UNCHANGED <<openR1, detR1>>
    ELSE
      /\ detR1' = FALSE
      /\ UNCHANGED <<openR1, markR1, probe>>
  ELSE IF w = "w1" /\ ~held["w1"]["r1"] /\ has THEN
    /\ markR1' = "none"
    /\ UNCHANGED <<openR1, detR1, probe>>
  ELSE UNCHANGED detail

PurgeDetailOn(w) ==
  IF w = "w1" THEN /\ openR1' = FALSE /\ detR1' = FALSE /\ markR1' = "none"
                   /\ UNCHANGED probe
  ELSE UNCHANGED detail

ProbeServe ==
  /\ probe = "sent"
  /\ probe' = IF home["r1"] = "X" THEN "deleted" ELSE "moved"
  /\ UNCHANGED <<server, budget, st, stores, openR1, detR1, markR1>>

(* The probe answer marks the detail only if the detail still waits for it. *)
ProbeReply ==
  /\ probe \in {"deleted", "moved"}
  /\ probe' = "none"
  /\ markR1' = IF ~ProbeFence \/ markR1 = "probing" THEN probe ELSE markR1
  /\ UNCHANGED <<server, budget, st, stores, openR1, detR1>>

(* ---------------- Server ---------------- *)

Move(r) ==
  /\ home[r] \in {"A", "B"}
  /\ Spend
  /\ home' = [home EXCEPT ![r] = IF @ = "A" THEN "B" ELSE "A"]
  /\ ver' = ver + 1
  /\ UNCHANGED <<access, st, stores, detail>>

Delete(r) ==
  /\ home[r] \in {"A", "B"}
  /\ Spend
  /\ home' = [home EXCEPT ![r] = "X"]
  /\ ver' = ver + 1
  /\ UNCHANGED <<access, st, stores, detail>>

Revoke ==
  /\ access
  /\ Spend
  /\ access' = FALSE
  /\ UNCHANGED <<home, ver, st, stores, detail>>

Restore ==
  /\ ~access
  /\ Spend
  /\ access' = TRUE
  /\ UNCHANGED <<home, ver, st, stores, detail>>

(* ---------------- Host ---------------- *)

(* One exact commit up to `ver`. A row that left A is removed either by a
   log delete or by a settle prune; both paths are possible. *)
Commit ==
  /\ st = "live"
  /\ access
  /\ wcur[host] < ver
  /\ \E viaPrune \in [Rows -> BOOLEAN] :
       LET kind == [r \in Rows |->
                      IF InA(r) THEN "up"
                      ELSE IF held[host][r] THEN (IF viaPrune[r] THEN "prune" ELSE "del")
                      ELSE "none"]
           keep(r) == ProtectDirty /\ Prot(r) /\ held[host][r]
           newHeld == [r \in Rows |->
                         IF kind[r] = "up" THEN TRUE
                         ELSE IF kind[r] = "none" THEN held[host][r]
                         ELSE keep(r)]
           newDef == [r \in Rows |->
                        IF kind[r] = "up" THEN FALSE
                        ELSE IF kind[r] = "none" THEN deferred[host][r]
                        ELSE keep(r)]
           onDisk(r) == kind[r] # "prune" \/ PersistPrune
           sent(r) == kind[r] # "prune" \/ ReplicateRemoval
       IN
       /\ held' = [held EXCEPT ![host] = newHeld]
       /\ deferred' = [deferred EXCEPT ![host] = newDef]
       /\ wcur' = [wcur EXCEPT ![host] = ver]
       /\ disk' = [r \in Rows |-> IF onDisk(r) THEN newHeld[r] ELSE disk[r] \/ newHeld[r]]
       /\ diskDef' = newDef
       /\ diskCur' = ver
       /\ repOps' = [r \in Rows |->
                       IF kind[r] = "up" THEN "up"
                       ELSE IF kind[r] \in {"del", "prune"} /\ sent(r) THEN "rm"
                       ELSE repOps[r]]
       /\ repCur' = ver
       /\ DetailStep(host, newHeld["r1"])
  /\ UNCHANGED <<server, budget, st, host, dirty>>

(* The server refuses the scope: purge the host and its disk, plant the
   persisted tombstone (st = "revoked"), and send the purge. *)
Refuse ==
  /\ st = "live"
  /\ ~access
  /\ st' = "revoked"
  /\ held' = [held EXCEPT ![host] = NoRows]
  /\ dirty' = [dirty EXCEPT ![host] = NoRows]
  /\ deferred' = [deferred EXCEPT ![host] = NoRows]
  /\ wcur' = [wcur EXCEPT ![host] = -1]
  /\ disk' = NoRows
  /\ diskDef' = NoRows
  /\ diskCur' = -1
  /\ repOps' = [r \in Rows |-> "rv"]
  /\ repCur' = -1
  /\ PurgeDetailOn(host)
  /\ UNCHANGED <<server, budget, host>>

Resubscribe ==
  /\ st \in {"evicted", "revoked"}
  /\ access
  /\ Spend
  /\ st' = "live"
  /\ UNCHANGED <<server, stores, detail>>

(* Eviction removes the scope's rows on every window; a dirty row and a row
   whose detail is open stay with a deferred removal and no mark. *)
Evict ==
  LET pinned(r) == r = "r1" /\ host = "w1" /\ openR1
      keep(r) == held[host][r] /\ (Prot(r) \/ pinned(r)) IN
  /\ st = "live"
  /\ Spend
  /\ st' = "evicted"
  /\ held' = [held EXCEPT ![host] = [r \in Rows |-> keep(r)]]
  /\ deferred' = [deferred EXCEPT ![host] = [r \in Rows |-> keep(r)]]
  /\ wcur' = [wcur EXCEPT ![host] = -1]
  /\ disk' = [r \in Rows |-> keep(r)]
  /\ diskDef' = [r \in Rows |-> keep(r)]
  /\ diskCur' = -1
  /\ repOps' = [r \in Rows |-> "ev"]
  /\ repCur' = -1
  /\ DetailStep(host, keep("r1"))
  /\ UNCHANGED <<server, host, dirty>>

(* ---------------- Follower ---------------- *)

FollowerApply ==
  LET f == Other(host)
      keep(r) == FollowerProtects /\ Prot(r) /\ held[f][r]
      pinned(r) == r = "r1" /\ f = "w1" /\ openR1 /\ held[f][r]
      newHeld == [r \in Rows |->
                    CASE repOps[r] = "up" -> TRUE
                      [] repOps[r] = "rm" -> keep(r)
                      [] repOps[r] = "ev" -> keep(r) \/ pinned(r)
                      [] repOps[r] = "rv" -> FALSE
                      [] OTHER -> held[f][r]]
      purge == \E r \in Rows : repOps[r] = "rv"
  IN
  /\ repOps # NoOps \/ wcur[f] # repCur
  /\ held' = [held EXCEPT ![f] = newHeld]
  /\ dirty' = [dirty EXCEPT ![f] = [r \in Rows |-> dirty[f][r] /\ repOps[r] # "rv"]]
  /\ deferred' = [deferred EXCEPT ![f] = [r \in Rows |->
                    CASE repOps[r] = "up" -> FALSE
                      [] repOps[r] = "rm" -> keep(r)
                      [] repOps[r] = "ev" -> keep(r) \/ pinned(r)
                      [] repOps[r] = "rv" -> FALSE
                      [] OTHER -> deferred[f][r]]]
  /\ wcur' = [wcur EXCEPT ![f] = repCur]
  /\ repOps' = NoOps
  /\ IF purge /\ FollowerPurgesPinned THEN PurgeDetailOn(f)
     ELSE DetailStep(f, newHeld["r1"])
  /\ UNCHANGED <<server, budget, st, host, disk, diskDef, diskCur, repCur>>

(* ---------------- Windows and roles ---------------- *)

LocalWrite(w, r) ==
  /\ st # "revoked"
  /\ held[w][r]
  /\ ~dirty[w][r]
  /\ ~(w = "w1" /\ r = "r1" /\ markR1 # "none")
  /\ Spend
  /\ dirty' = [dirty EXCEPT ![w][r] = TRUE]
  /\ UNCHANGED <<server, st, host, held, deferred, wcur, disk, diskDef, diskCur, repOps, repCur, detail>>

(* The write settles, accepted or rejected, and its outbox entry retires.
   Every window watches the shared outbox; a removal deferred on any window
   applies once no unsent write protects the row. *)
Ack(w, r) ==
  LET stillProt == \E v \in Windows : v # w /\ dirty[v][r]
      release(v) == deferred[v][r] /\ ~stillProt /\ ~Pinned(v, r)
  IN
  /\ dirty[w][r]
  /\ dirty' = [dirty EXCEPT ![w][r] = FALSE]
  /\ held' = [v \in Windows |-> [held[v] EXCEPT ![r] = @ /\ ~release(v)]]
  /\ deferred' = [v \in Windows |-> [deferred[v] EXCEPT ![r] = @ /\ ~release(v)]]
  /\ IF release(host) THEN
       /\ disk' = [disk EXCEPT ![r] = FALSE]
       /\ diskDef' = [diskDef EXCEPT ![r] = FALSE]
     ELSE UNCHANGED <<disk, diskDef>>
  /\ DetailStep("w1", held["w1"]["r1"] /\ ~(r = "r1" /\ release("w1")))
  /\ UNCHANGED <<server, budget, st, host, wcur, diskCur, repOps, repCur>>

Open ==
  /\ held["w1"]["r1"]
  /\ ~openR1
  /\ openR1' = TRUE
  /\ detR1' = TRUE
  /\ markR1' = "none"
  /\ UNCHANGED <<server, budget, st, stores, probe>>

(* Closing the detail drops it and its mark, and applies a removal that the
   open detail alone deferred. *)
Close ==
  LET release == deferred["w1"]["r1"] /\ ~Prot("r1") IN
  /\ openR1
  /\ openR1' = FALSE
  /\ detR1' = FALSE
  /\ markR1' = "none"
  /\ held' = IF release THEN [held EXCEPT !["w1"]["r1"] = FALSE] ELSE held
  /\ deferred' = IF release THEN [deferred EXCEPT !["w1"]["r1"] = FALSE] ELSE deferred
  /\ IF release /\ host = "w1" THEN
       /\ disk' = [disk EXCEPT !["r1"] = FALSE]
       /\ diskDef' = [diskDef EXCEPT !["r1"] = FALSE]
     ELSE UNCHANGED <<disk, diskDef>>
  /\ UNCHANGED <<server, budget, st, host, dirty, wcur, diskCur, repOps, repCur, probe>>

(* The host loses its lock and the other window is promoted. It writes no
   rows. A revoked scope's persisted tombstone purges the promoted window
   first. Otherwise the promoted window adopts the scope's rows, deferrals
   and cursor from disk (the old host wrote them before it published) and
   replays its own unsent writes; the demoted window resyncs from it. *)
Failover ==
  LET f == Other(host)
      fromDisk == [r \in Rows |-> (disk[r] /\ (~diskDef[r] \/ Prot(r))) \/ dirty[f][r]]
      keepDef(r) == fromDisk[r] /\ Prot(r) /\ (diskDef[r] \/ ~disk[r])
  IN
  /\ Spend
  /\ host' = f
  /\ IF st = "revoked" /\ PromoteAppliesTombstone THEN
       /\ held' = [held EXCEPT ![f] = NoRows]
       /\ dirty' = [dirty EXCEPT ![f] = NoRows]
       /\ deferred' = [deferred EXCEPT ![f] = NoRows]
       /\ wcur' = [wcur EXCEPT ![f] = -1]
       /\ repOps' = [r \in Rows |-> "rv"]
       /\ repCur' = -1
       /\ PurgeDetailOn(f)
     ELSE IF st = "revoked" THEN
       /\ repOps' = [r \in Rows |-> IF held[f][r] /\ ~deferred[f][r] THEN "up" ELSE "rm"]
       /\ repCur' = wcur[f]
       /\ UNCHANGED <<held, dirty, deferred, wcur, detail>>
     ELSE
       /\ held' = [held EXCEPT ![f] = fromDisk]
       /\ deferred' = [deferred EXCEPT ![f] = [r \in Rows |-> keepDef(r)]]
       /\ wcur' = [wcur EXCEPT ![f] = diskCur]
       /\ repOps' = [r \in Rows |-> IF fromDisk[r] /\ ~keepDef(r) THEN "up" ELSE "rm"]
       /\ repCur' = diskCur
       /\ DetailStep(f, fromDisk["r1"])
       /\ UNCHANGED dirty
  /\ UNCHANGED <<server, st, disk, diskDef, diskCur>>

(* The host window reloads from disk and replays its own unsent writes.
   When its outbox protection is ready (seeded from the shared outbox), a
   deferred removal that no unsent write protects applies, and a replayed
   row that the disk no longer holds keeps a deferred removal. The follower resyncs; in
   a revoked scope the persisted tombstone sends the purge again. *)
Reload ==
  LET newHeld == [r \in Rows |-> (disk[r] /\ (~diskDef[r] \/ Prot(r))) \/ dirty[host][r]]
      keepDef(r) == newHeld[r] /\ Prot(r) /\ (diskDef[r] \/ ~disk[r])
  IN
  /\ Spend
  /\ held' = [held EXCEPT ![host] = newHeld]
  /\ deferred' = [deferred EXCEPT ![host] = [r \in Rows |-> keepDef(r)]]
  /\ wcur' = [wcur EXCEPT ![host] = diskCur]
  /\ disk' = newHeld
  /\ diskDef' = [r \in Rows |-> keepDef(r)]
  /\ repOps' = [r \in Rows |->
                  IF st = "revoked" THEN "rv"
                  ELSE IF newHeld[r] /\ ~keepDef(r) THEN "up" ELSE "rm"]
  /\ repCur' = diskCur
  /\ IF host = "w1" THEN /\ openR1' = FALSE /\ detR1' = FALSE /\ markR1' = "none"
                        /\ UNCHANGED probe
     ELSE UNCHANGED detail
  /\ UNCHANGED <<server, st, host, dirty, diskCur>>

Next ==
  \/ \E r \in Rows : Move(r) \/ Delete(r)
  \/ Revoke
  \/ Restore
  \/ Commit
  \/ Refuse
  \/ Resubscribe
  \/ Evict
  \/ FollowerApply
  \/ \E w \in Windows, r \in Rows : LocalWrite(w, r) \/ Ack(w, r)
  \/ Open
  \/ Close
  \/ ProbeServe
  \/ ProbeReply
  \/ Failover
  \/ Reload

Spec == Init /\ [][Next]_vars

(* ---------------- Rules ---------------- *)

F == Other(host)
Quiet == st = "live" /\ wcur[host] = ver

(* A caught-up host holds exactly the server's rows of A, except rows that
   an unsent write protects. *)
LiveExact ==
  Quiet => \A r \in Rows : (~Prot(r) /\ ~deferred[host][r]) => (held[host][r] <=> InA(r))

(* After replication settles, the follower holds what the host holds. *)
FollowerSynced ==
  (Quiet /\ repOps = NoOps) =>
    \A r \in Rows : (~Prot(r) /\ ~deferred[F][r] /\ ~deferred[host][r]) =>
                     (held[F][r] <=> held[host][r])

(* Once replication settles, a deferred removal waits only for an unsent
   write or an open detail. *)
DeferralJustified ==
  repOps = NoOps =>
    \A w \in Windows, r \in Rows : deferred[w][r] => (Prot(r) \/ Pinned(w, r))

NoLostLocalWrites ==
  st # "revoked" => \A w \in Windows, r \in Rows : dirty[w][r] => held[w][r]

DetailHonest ==
  /\ (detR1 /\ ~held["w1"]["r1"]) => (openR1 /\ markR1 # "none")
  /\ markR1 # "none" => (detR1 /\ openR1 /\ ~held["w1"]["r1"])
  /\ markR1 = "deleted" => home["r1"] = "X"

RevokedGone ==
  (st = "revoked" /\ repOps = NoOps) =>
    /\ \A w \in Windows, r \in Rows : ~held[w][r]
    /\ \A r \in Rows : ~disk[r]
    /\ ~detR1
====

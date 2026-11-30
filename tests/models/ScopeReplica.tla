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
   persisted revocation before it serves. Window w1 can open r1's detail;
   a removed open parent keeps its detail with a probed mark, "deleted" or
   "moved", until the window closes it.

   Each guard CONSTANT, set to FALSE, must give the counterexample named in
   expectations.json. *)
EXTENDS Integers

CONSTANTS PersistPrune,            \* a prune is written to disk with the cursor
          ReplicateRemoval,        \* a prune is replicated to the follower
          FollowerProtects,        \* the follower defers removal of a dirty row
          ProtectDirty,            \* the host defers removal of a dirty row
          ProbeOpenDetail,         \* a removed open parent is probed: deleted or moved
          FollowerPurgesPinned,    \* a replicated revocation drops open details
          PromoteAppliesTombstone, \* a promoted window applies a persisted revocation
          Budget                   \* number of environment events

Rows == {"r1", "r2"}
Windows == {"w1", "w2"}
Other(w) == IF w = "w1" THEN "w2" ELSE "w1"

VARIABLES
  home, ver, access, budget, st,
  host, held, dirty, deferred, wcur, disk, diskDef, diskCur, repOps, repCur,
  openR1, detR1, markR1

server == <<home, ver, access>>
stores == <<host, held, dirty, deferred, wcur, disk, diskDef, diskCur, repOps, repCur>>
detail == <<openR1, detR1, markR1>>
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

Spend == budget > 0 /\ budget' = budget - 1

DetailStep(w, has) ==
  IF w = "w1" /\ held["w1"]["r1"] /\ ~has THEN
    IF openR1 THEN
      /\ markR1' = IF ProbeOpenDetail /\ home["r1"] # "X" THEN "moved" ELSE "deleted"
      /\ UNCHANGED <<openR1, detR1>>
    ELSE
      /\ detR1' = FALSE
      /\ UNCHANGED <<openR1, markR1>>
  ELSE IF w = "w1" /\ ~held["w1"]["r1"] /\ has THEN
    /\ markR1' = "none"
    /\ UNCHANGED <<openR1, detR1>>
  ELSE UNCHANGED detail

PurgeDetailOn(w) ==
  IF w = "w1" THEN /\ openR1' = FALSE /\ detR1' = FALSE /\ markR1' = "none"
  ELSE UNCHANGED detail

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
           keep(r) == ProtectDirty /\ dirty[host][r] /\ held[host][r]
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

Evict ==
  LET keep(r) == dirty[host][r] /\ held[host][r] IN
  /\ st = "live"
  /\ ~openR1
  /\ Spend
  /\ st' = "evicted"
  /\ held' = [held EXCEPT ![host] = [r \in Rows |-> keep(r)]]
  /\ deferred' = [deferred EXCEPT ![host] = [r \in Rows |-> keep(r)]]
  /\ wcur' = [wcur EXCEPT ![host] = -1]
  /\ disk' = [r \in Rows |-> keep(r)]
  /\ diskDef' = [r \in Rows |-> keep(r)]
  /\ diskCur' = -1
  /\ repOps' = [r \in Rows |-> "rm"]
  /\ repCur' = -1
  /\ DetailStep(host, keep("r1"))
  /\ UNCHANGED <<server, host, dirty>>

(* ---------------- Follower ---------------- *)

FollowerApply ==
  LET f == Other(host)
      keep(r) == FollowerProtects /\ dirty[f][r] /\ held[f][r]
      newHeld == [r \in Rows |->
                    CASE repOps[r] = "up" -> TRUE
                      [] repOps[r] = "rm" -> keep(r)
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

(* The write settles, accepted or rejected, and its protection clears. A
   removal deferred for it applies now. *)
Ack(w, r) ==
  LET newHeld == [held[w] EXCEPT ![r] = @ /\ ~deferred[w][r]] IN
  /\ dirty[w][r]
  /\ dirty' = [dirty EXCEPT ![w][r] = FALSE]
  /\ held' = [held EXCEPT ![w] = newHeld]
  /\ deferred' = [deferred EXCEPT ![w][r] = FALSE]
  /\ IF w = host THEN
       /\ disk' = [disk EXCEPT ![r] = newHeld[r]]
       /\ diskDef' = deferred'[w]
       /\ diskCur' = wcur[w]
     ELSE UNCHANGED <<disk, diskDef, diskCur>>
  /\ DetailStep(w, newHeld["r1"])
  /\ UNCHANGED <<server, budget, st, host, wcur, repOps, repCur>>

Open ==
  /\ held["w1"]["r1"]
  /\ ~openR1
  /\ openR1' = TRUE
  /\ detR1' = TRUE
  /\ markR1' = "none"
  /\ UNCHANGED <<server, budget, st, stores>>

Close ==
  /\ openR1
  /\ openR1' = FALSE
  /\ detR1' = FALSE
  /\ markR1' = "none"
  /\ UNCHANGED <<server, budget, st, stores>>

(* The host loses its lock and the other window is promoted. A revoked
   scope's persisted tombstone purges the promoted window first; otherwise
   the promoted window writes its store and its own cursor to disk in one
   transaction, and the demoted window resyncs from it. *)
Failover ==
  LET f == Other(host) IN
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
     ELSE
       /\ repOps' = [r \in Rows |-> IF held[f][r] /\ ~deferred[f][r] THEN "up" ELSE "rm"]
       /\ repCur' = wcur[f]
       /\ UNCHANGED <<held, dirty, deferred, wcur, detail>>
  /\ disk' = IF st = "revoked" /\ PromoteAppliesTombstone THEN NoRows ELSE held[f]
  /\ diskDef' = IF st = "revoked" /\ PromoteAppliesTombstone THEN NoRows ELSE deferred[f]
  /\ diskCur' = IF st = "revoked" /\ PromoteAppliesTombstone THEN -1 ELSE wcur[f]
  /\ UNCHANGED <<server, st>>

(* The host window reloads from disk and replays its own outbox, which
   brings back its unsent writes. When its outbox protection is ready, a
   deferred removal that no write of this window protects applies (the
   mark may belong to another window's write), and a replayed row that the
   disk no longer holds keeps a deferred removal. The follower resyncs; in
   a revoked scope the persisted tombstone sends the purge again. *)
Reload ==
  LET keepDef(r) == dirty[host][r] /\ (diskDef[r] \/ ~disk[r])
      newHeld == [r \in Rows |-> (disk[r] /\ ~diskDef[r]) \/ dirty[host][r]]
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
  /\ PurgeDetailOn(host)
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
  \/ Failover
  \/ Reload

Spec == Init /\ [][Next]_vars

(* ---------------- Rules ---------------- *)

F == Other(host)
Quiet == st = "live" /\ wcur[host] = ver

(* A caught-up host holds exactly the server's rows of A, except rows with
   an unsent local write. *)
LiveExact ==
  Quiet => \A r \in Rows : ~dirty[host][r] => (held[host][r] <=> InA(r))

(* After replication settles, the follower holds what the host holds. *)
FollowerSynced ==
  (Quiet /\ repOps = NoOps) =>
    \A r \in Rows : (~dirty[F][r] /\ ~dirty[host][r]) => (held[F][r] <=> held[host][r])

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

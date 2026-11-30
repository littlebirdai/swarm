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
   "deleted" or "moved", until the window closes it; an unauthenticated
   probe answer leaves the mark. Eviction keeps an open row with no mark.

   The outbox is in IndexedDB and the rows are in another store. A Dexie
   commit reads the outbox inside its own transaction (Commit). A SQLite
   commit cannot: it reads the outbox first (CommitStart), then writes
   (CommitWrite); an enqueue that lands in between is caught by the re-read
   after the transaction, which writes a deleted protected row back with a
   deferral (SqliteRestores). Either commit reports a protection that only
   its read saw back into the host's memory, as a deferral, and re-checks
   after the commit the rows it kept or deferred: one whose protection
   retired while the commit ran is removed at once (PostCommitRecheck),
   else its deferral strands.

   The SQLite file rotates to a fresh, empty generation (the SQLite cache
   spec's M12, M16). Rotate models it: the rows an unsent write protects
   are written back, the cursor is not, and under RotationRefill the host
   treats its scope knowledge as unbacked (wcur[host] <- -1) so its next
   commit refills the rows and the cursor into the new file together.
   Without the rule, the liveness flush writes the memory cursor into the
   fresh file (CursorFlush) and a reload then serves a caught-up cursor
   over a file that lacks the rows.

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
          DiskChecksOutbox,        \* a Dexie disk delete re-reads the shared outbox in its transaction
          SqliteRestores,          \* after a two-phase commit, a row that a late enqueue protects is written back
          PostCommitRecheck,       \* after a commit, a kept or deferred row whose protection retired is removed at once
          RotationRefill,          \* a generation rotation leaves the scope unbacked; the next commit refills rows and cursor together
          ProbeAuth,               \* an unauthenticated probe answer leaves the mark and asks again
          Budget                   \* number of environment events

Rows == {"r1", "r2"}
Windows == {"w1", "w2"}
Other(w) == IF w = "w1" THEN "w2" ELSE "w1"

VARIABLES
  home, ver, access, budget, st,
  host, held, dirty, knows, deferred, wcur, disk, diskDef, diskCur, rotated, repOps, repCur,
  openR1, detR1, markR1, probe,
  commitOpen, readProt

server == <<home, ver, access>>
stores == <<host, held, dirty, knows, deferred, wcur, disk, diskDef, diskCur, rotated, repOps, repCur>>
detail == <<openR1, detR1, markR1, probe>>
twoPhase == <<commitOpen, readProt>>
vars == <<server, budget, st, stores, detail, twoPhase>>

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
  /\ knows = [w \in Windows |-> NoRows]
  /\ deferred = [w \in Windows |-> NoRows]
  /\ wcur = [w \in Windows |-> -1]
  /\ disk = NoRows
  /\ diskDef = NoRows
  /\ diskCur = -1
  /\ rotated = FALSE
  /\ repOps = NoOps
  /\ repCur = -1
  /\ openR1 = FALSE
  /\ detR1 = FALSE
  /\ markR1 = "none"
  /\ probe = "none"
  /\ commitOpen = FALSE
  /\ readProt = NoRows

Spend == budget > 0 /\ budget' = budget - 1

(* The outbox is one table per origin and account, so an unsent write of
   any window protects the row on every window. *)
Prot(r) == \E w \in Windows : dirty[w][r]
(* What window w knows of the shared outbox in memory: its own entries and
   the enqueue broadcasts it has received. *)
Knows(w, r) == knows[w][r]
(* A disk delete runs in one transaction that re-reads the shared outbox. *)
DiskProt(r) == IF DiskChecksOutbox THEN Prot(r) ELSE knows[host][r]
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
  /\ UNCHANGED <<server, budget, st, stores, openR1, detR1, markR1, twoPhase>>

(* The probe can also come back unauthenticated: a token refresh. It only
   answers a probe in flight. *)
UnauthProbe ==
  /\ probe = "sent"
  /\ Spend
  /\ probe' = "unauth"
  /\ UNCHANGED <<server, st, stores, openR1, detR1, markR1, twoPhase>>

(* The probe answer marks the detail only if the detail still waits for it.
   An unauthenticated answer leaves the mark and asks again (ProbeAuth);
   without the guard it reads as "deleted". *)
ProbeReply ==
  /\ probe \in {"deleted", "moved", "unauth"}
  /\ IF probe = "unauth" /\ ProbeAuth THEN
       /\ probe' = "sent"
       /\ UNCHANGED markR1
     ELSE
       /\ probe' = "none"
       /\ markR1' = IF ~ProbeFence \/ markR1 = "probing"
                     THEN IF probe = "unauth" THEN "deleted" ELSE probe
                     ELSE markR1
  /\ UNCHANGED <<server, budget, st, stores, openR1, detR1, twoPhase>>

(* ---------------- Server ---------------- *)

Move(r) ==
  /\ home[r] \in {"A", "B"}
  /\ Spend
  /\ home' = [home EXCEPT ![r] = IF @ = "A" THEN "B" ELSE "A"]
  /\ ver' = ver + 1
  /\ UNCHANGED <<access, st, stores, detail, twoPhase>>

Delete(r) ==
  /\ home[r] \in {"A", "B"}
  /\ Spend
  /\ home' = [home EXCEPT ![r] = "X"]
  /\ ver' = ver + 1
  /\ UNCHANGED <<access, st, stores, detail, twoPhase>>

Revoke ==
  /\ access
  /\ Spend
  /\ access' = FALSE
  /\ UNCHANGED <<home, ver, st, stores, detail, twoPhase>>

Restore ==
  /\ ~access
  /\ Spend
  /\ access' = TRUE
  /\ UNCHANGED <<home, ver, st, stores, detail, twoPhase>>

(* ---------------- Host ---------------- *)

(* One exact commit up to `ver`. A row that left A is removed either by a
   log delete or by a settle prune; both paths are possible. The commit
   reports a protection that only its read saw back into the host's memory:
   the row stays there too, with a deferral. *)
Commit ==
  /\ st = "live"
  /\ access
  /\ wcur[host] < ver
  /\ \E viaPrune \in [Rows -> BOOLEAN] :
       LET kind == [r \in Rows |->
                      IF InA(r) THEN "up"
                      ELSE IF held[host][r] THEN (IF viaPrune[r] THEN "prune" ELSE "del")
                      ELSE "none"]
           keep(r) == ProtectDirty /\ (Knows(host, r) \/ DiskProt(r)) /\ held[host][r]
           diskKeep(r) == ProtectDirty /\ DiskProt(r) /\ disk[r]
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
       /\ disk' = [r \in Rows |->
                    CASE kind[r] = "up" -> TRUE
                      [] kind[r] = "none" -> disk[r]
                      [] OTHER -> IF onDisk(r) THEN diskKeep(r) ELSE disk[r]]
       /\ diskDef' = [r \in Rows |->
                       CASE kind[r] = "up" -> FALSE
                         [] kind[r] = "none" -> diskDef[r]
                         [] OTHER -> IF onDisk(r) THEN diskKeep(r) ELSE diskDef[r]]
       /\ diskCur' = ver
       /\ repOps' = [r \in Rows |->
                       IF kind[r] = "up" THEN "up"
                       ELSE IF kind[r] \in {"del", "prune"} /\ sent(r) THEN "rm"
                       ELSE repOps[r]]
       /\ repCur' = ver
       /\ rotated' = FALSE
       /\ DetailStep(host, newHeld["r1"])
  /\ UNCHANGED <<server, budget, st, host, dirty, knows, twoPhase>>

(* The SQLite commit: the outbox is read in IndexedDB before the
   transaction (CommitStart). Other windows can write in between. *)
CommitStart ==
  /\ st = "live"
  /\ access
  /\ wcur[host] < ver
  /\ ~commitOpen
  /\ commitOpen' = TRUE
  /\ readProt' = [r \in Rows |-> Prot(r)]
  /\ UNCHANGED <<server, budget, st, stores, detail>>

(* ...and the transaction (CommitWrite) keeps a row on what the read saw
   (readProt) and on what the host knows since, never on the live
   protection: the disk decision is made from the read. The re-check after
   the transaction (PostCommitRecheck) removes at once a row it kept or
   deferred whose protection retired while the commit ran, and under
   SqliteRestores writes back a row the transaction deleted that the
   re-read finds protected. *)
CommitWrite ==
  /\ commitOpen
  /\ st = "live"
  /\ access
  /\ wcur[host] < ver
  /\ commitOpen' = FALSE
  /\ \E viaPrune \in [Rows -> BOOLEAN] :
       LET kind == [r \in Rows |->
                      IF InA(r) THEN "up"
                      ELSE IF held[host][r] THEN (IF viaPrune[r] THEN "prune" ELSE "del")
                      ELSE "none"]
           seen(r) == Knows(host, r) \/ readProt[r]
           restore(r) == SqliteRestores /\ Prot(r)
           stranded(r) == PostCommitRecheck /\ seen(r) /\ ~restore(r)
                           /\ ~Prot(r) /\ ~Pinned(host, r)
           keep(r) == ProtectDirty /\ held[host][r] /\ (seen(r) \/ restore(r)) /\ ~stranded(r)
           diskKeep(r) == ProtectDirty /\ disk[r] /\ (seen(r) \/ restore(r)) /\ ~stranded(r)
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
       /\ disk' = [r \in Rows |->
                    CASE kind[r] = "up" -> TRUE
                      [] kind[r] = "none" -> disk[r]
                      [] OTHER -> IF onDisk(r) THEN diskKeep(r) ELSE disk[r]]
       /\ diskDef' = [r \in Rows |->
                       CASE kind[r] = "up" -> FALSE
                         [] kind[r] = "none" -> diskDef[r]
                         [] OTHER -> IF onDisk(r) THEN diskKeep(r) ELSE diskDef[r]]
       /\ diskCur' = ver
       /\ repOps' = [r \in Rows |->
                       IF kind[r] = "up" THEN "up"
                       ELSE IF kind[r] \in {"del", "prune"} /\ sent(r) THEN "rm"
                       ELSE repOps[r]]
       /\ repCur' = ver
       /\ rotated' = FALSE
       /\ DetailStep(host, newHeld["r1"])
  /\ UNCHANGED <<server, budget, st, host, dirty, knows, readProt>>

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
  /\ knows' = [v \in Windows |-> [r \in Rows |->
                  knows[v][r] /\ \E u \in Windows : u # host /\ dirty[u][r]]]
  /\ commitOpen' = FALSE
  /\ rotated' = FALSE
  /\ UNCHANGED <<server, budget, host, readProt>>

(* The replication channel is ordered; the model merges operations per row,
   so a purge must reach the follower before the next operation. *)
Resubscribe ==
  /\ st \in {"evicted", "revoked"}
  /\ access
  /\ \A r \in Rows : repOps[r] # "rv"
  /\ Spend
  /\ st' = "live"
  /\ commitOpen' = FALSE
  /\ UNCHANGED <<server, stores, detail, readProt>>

(* Eviction removes the scope's rows on every window; a dirty row and a row
   whose detail is open stay with a deferred removal and no mark. *)
Evict ==
  LET pinned(r) == r = "r1" /\ host = "w1" /\ openR1
      keep(r) == held[host][r] /\ (Knows(host, r) \/ pinned(r))
      diskKeep(r) == disk[r] /\ (DiskProt(r) \/ pinned(r)) IN
  /\ st = "live"
  /\ Spend
  /\ st' = "evicted"
  /\ held' = [held EXCEPT ![host] = [r \in Rows |-> keep(r)]]
  /\ deferred' = [deferred EXCEPT ![host] = [r \in Rows |-> keep(r)]]
  /\ wcur' = [wcur EXCEPT ![host] = -1]
  /\ disk' = [r \in Rows |-> diskKeep(r)]
  /\ diskDef' = [r \in Rows |-> diskKeep(r)]
  /\ diskCur' = -1
  /\ repOps' = [r \in Rows |-> "ev"]
  /\ repCur' = -1
  /\ DetailStep(host, keep("r1"))
  /\ commitOpen' = FALSE
  /\ rotated' = FALSE
  /\ UNCHANGED <<server, host, dirty, knows, readProt>>

(* A generation rotation (the SQLite cache spec's M12, M16): the worker
   crashed or a sibling rotated, and the window's next file is fresh and
   empty. The rows an unsent write protects are written back (the full
   write covers them); the scope cursor is not, and every scope cursor in
   the new file counts as unbacked. Under RotationRefill the host treats
   its scope knowledge as unbacked (wcur[host] <- -1): its next commit
   comes from a fresh read and writes the rows, the memory tombstones and
   deferrals, and the cursor into the new file together. Without the rule
   the window keeps serving from its memory cursor and the liveness flush
   may write it into the fresh file (CursorFlush). *)
Rotate ==
  /\ st # "revoked"
  /\ Spend
  /\ disk' = [r \in Rows |-> Prot(r)]
  /\ diskDef' = [r \in Rows |-> Prot(r) /\ diskDef[r]]
  /\ diskCur' = -1
  /\ rotated' = TRUE
  /\ wcur' = IF RotationRefill THEN [wcur EXCEPT ![host] = -1] ELSE wcur
  /\ commitOpen' = FALSE
  /\ UNCHANGED <<server, st, host, held, dirty, knows, deferred, repOps, repCur, detail, readProt>>

CursorFlush ==
  /\ ~RotationRefill
  /\ rotated
  /\ diskCur' = wcur[host]
  /\ UNCHANGED <<server, budget, st, host, held, dirty, knows, deferred, wcur,
                 disk, diskDef, rotated, repOps, repCur, detail, readProt, commitOpen>>

(* ---------------- Follower ---------------- *)

FollowerApply ==
  LET f == Other(host)
      keep(r) == FollowerProtects /\ Knows(f, r) /\ held[f][r]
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
  /\ knows' = IF purge THEN [v \in Windows |-> [r \in Rows |->
                                knows[v][r] /\ \E u \in Windows : u # f /\ dirty[u][r]]]
             ELSE knows
  /\ UNCHANGED <<server, budget, st, host, disk, diskDef, diskCur, repCur, twoPhase, rotated>>

(* ---------------- Windows and roles ---------------- *)

(* A local write. The host persists the written row: its own write through
   its write-through, a follower's write when the follower's mut arrives
   (taken here as one step). A row the host no longer holds is persisted
   with a deferred removal. *)
LocalWrite(w, r) ==
  /\ st # "revoked"
  /\ held[w][r]
  /\ ~dirty[w][r]
  /\ ~(w = "w1" /\ r = "r1" /\ markR1 # "none")
  /\ Spend
  /\ dirty' = [dirty EXCEPT ![w][r] = TRUE]
  /\ knows' = [knows EXCEPT ![w][r] = TRUE]
  /\ disk' = [disk EXCEPT ![r] = TRUE]
  /\ diskDef' = [diskDef EXCEPT ![r] = IF held[host][r] THEN deferred[host][r] ELSE TRUE]
  /\ UNCHANGED <<server, st, host, held, deferred, wcur, diskCur, repOps, repCur, detail, twoPhase, rotated>>

(* The enqueue broadcast on the outbox channel reaches another window. *)
EnqueueSeen(w, r) ==
  /\ Prot(r)
  /\ ~knows[w][r]
  /\ knows' = [knows EXCEPT ![w][r] = TRUE]
  /\ UNCHANGED <<server, budget, st, host, held, dirty, deferred, wcur, disk, diskDef, diskCur, repOps, repCur, detail, twoPhase, rotated>>

(* The write settles, accepted or rejected, and its outbox entry retires.
   Every window watches the shared outbox; a removal deferred on any window
   applies once no unsent write protects the row. *)
Ack(w, r) ==
  LET stillProt == \E v \in Windows : v # w /\ dirty[v][r]
      release(v) == deferred[v][r] /\ ~stillProt /\ ~Pinned(v, r)
  IN
  /\ dirty[w][r]
  /\ dirty' = [dirty EXCEPT ![w][r] = FALSE]
  /\ knows' = IF stillProt THEN knows
             ELSE [v \in Windows |-> [knows[v] EXCEPT ![r] = FALSE]]
  /\ held' = [v \in Windows |-> [held[v] EXCEPT ![r] = @ /\ ~release(v)]]
  /\ deferred' = [v \in Windows |-> [deferred[v] EXCEPT ![r] = @ /\ ~release(v)]]
  /\ IF diskDef[r] /\ ~stillProt /\ ~Pinned(host, r) THEN
       /\ disk' = [disk EXCEPT ![r] = FALSE]
       /\ diskDef' = [diskDef EXCEPT ![r] = FALSE]
     ELSE UNCHANGED <<disk, diskDef>>
  /\ DetailStep("w1", held["w1"]["r1"] /\ ~(r = "r1" /\ release("w1")))
  /\ UNCHANGED <<server, budget, st, host, wcur, diskCur, repOps, repCur, twoPhase, rotated>>

Open ==
  /\ held["w1"]["r1"]
  /\ ~openR1
  /\ openR1' = TRUE
  /\ detR1' = TRUE
  /\ markR1' = "none"
  /\ UNCHANGED <<server, budget, st, stores, probe, twoPhase>>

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
  /\ UNCHANGED <<server, budget, st, host, dirty, knows, wcur, diskCur, repOps, repCur, probe, twoPhase, rotated>>

(* The host loses its lock and the other window is promoted. It writes no
   rows except those it keeps for its own unsent writes, with a deferral. A revoked scope's persisted tombstone purges the promoted window
   first. Otherwise the promoted window adopts the scope's rows, deferrals
   and cursor from disk (the old host wrote them before it published),
   reseeds its outbox knowledge, and merges: a row that its own pending
   locks or its open page hold stays, with a deferred removal when the disk
   no longer has it (an evicted scope's row is not probed); the demoted
   window resyncs from it. *)
Failover ==
  LET f == Other(host)
      fromDisk == [r \in Rows |-> disk[r] /\ (~diskDef[r] \/ Prot(r))]
      ownKeep(r) == held[f][r] /\ (dirty[f][r] \/ Pinned(f, r))
      adopted == [r \in Rows |-> fromDisk[r] \/ ownKeep(r)]
      keepDef(r) == adopted[r] /\ ((Prot(r) /\ diskDef[r]) \/ (ownKeep(r) /\ ~fromDisk[r]))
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
       /\ held' = [held EXCEPT ![f] = adopted]
       /\ deferred' = [deferred EXCEPT ![f] = [r \in Rows |-> keepDef(r)]]
       /\ wcur' = [wcur EXCEPT ![f] = diskCur]
       /\ repOps' = [r \in Rows |-> IF adopted[r] /\ ~keepDef(r) THEN "up" ELSE "rm"]
       /\ repCur' = diskCur
       /\ DetailStep(f, adopted["r1"])
       /\ UNCHANGED dirty
  /\ knows' = [knows EXCEPT ![f] = [r \in Rows |-> Prot(r)]]
  /\ LET keepWrite(r) == st # "revoked" /\ held[f][r] /\ dirty[f][r] /\ ~fromDisk[r] IN
     /\ disk' = [r \in Rows |-> disk[r] \/ keepWrite(r)]
     /\ diskDef' = [r \in Rows |-> diskDef[r] \/ keepWrite(r)]
  /\ commitOpen' = FALSE
  /\ rotated' = FALSE
  /\ UNCHANGED <<server, st, diskCur, readProt>>

(* The host window reloads its rows from disk; its unsent writes stay in the
   outbox (sent to the server) and keep their pending locks. When its outbox
   protection is ready (seeded from the shared outbox), a deferred removal
   that no unsent write protects applies. The follower resyncs; in
   a revoked scope the persisted tombstone sends the purge again. *)
Reload ==
  LET newHeld == [r \in Rows |-> disk[r] /\ (~diskDef[r] \/ Prot(r))]
      keepDef(r) == newHeld[r] /\ Prot(r) /\ diskDef[r]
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
  /\ knows' = [knows EXCEPT ![host] = [r \in Rows |-> Prot(r)]]
  /\ commitOpen' = FALSE
  /\ UNCHANGED <<server, st, host, dirty, diskCur, readProt, rotated>>

(* A follower window reloads: its rows come from the shared disk (its
   unsent writes stay in the outbox and keep their pending locks, but their
   row data comes from disk), then it asks the host for a snapshot. *)
FollowerReload ==
  LET f == Other(host)
      newHeld == [r \in Rows |-> disk[r] /\ (~diskDef[r] \/ Prot(r))]
  IN
  /\ st # "revoked"
  /\ Spend
  /\ held' = [held EXCEPT ![f] = newHeld]
  /\ deferred' = [deferred EXCEPT ![f] = [r \in Rows |-> newHeld[r] /\ Prot(r) /\ diskDef[r]]]
  /\ knows' = [knows EXCEPT ![f] = [r \in Rows |-> Prot(r)]]
  /\ wcur' = [wcur EXCEPT ![f] = diskCur]
  /\ repOps' = [r \in Rows |-> IF held[host][r] /\ ~deferred[host][r] THEN "up" ELSE "rm"]
  /\ repCur' = wcur[host]
  /\ IF f = "w1" THEN /\ openR1' = FALSE /\ detR1' = FALSE /\ markR1' = "none"
                     /\ UNCHANGED probe
     ELSE UNCHANGED detail
  /\ commitOpen' = FALSE
  /\ UNCHANGED <<server, st, host, dirty, disk, diskDef, diskCur, readProt, rotated>>

Next ==
  \/ \E r \in Rows : Move(r) \/ Delete(r)
  \/ Revoke
  \/ Restore
  \/ Commit
  \/ CommitStart
  \/ CommitWrite
  \/ Refuse
  \/ Resubscribe
  \/ Evict
  \/ Rotate
  \/ CursorFlush
  \/ FollowerApply
  \/ \E w \in Windows, r \in Rows : LocalWrite(w, r) \/ Ack(w, r) \/ EnqueueSeen(w, r)
  \/ Open
  \/ Close
  \/ ProbeServe
  \/ UnauthProbe
  \/ ProbeReply
  \/ Failover
  \/ Reload
  \/ FollowerReload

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

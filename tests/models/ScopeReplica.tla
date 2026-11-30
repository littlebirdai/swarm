---- MODULE ScopeReplica ----
(* Interest-scope sync, part 2: the client stores of one followed scope A
   across two windows, the disk, protections and roles. A host commit is the
   exact read that ScopeSync.tla proves (RefillExact), taken here as one
   atomic step; `ver` counts server writes, and `wcur` is the version a
   window's store reflects.

   The host commits each change as "up", "del" (a delete from the log or the
   settle read) or "prune" (absent from a settle composition), persists it
   with its cursor in one disk write, and replicates the authoritative
   decision. The commit writes the complete settled row set: every row it
   holds after the commit goes to the disk, not only the rows a diff patch
   would touch. A removal that hits a dirty row is deferred and persisted
   with the row; the ack (accepted or rejected write) applies it. The
   follower applies replicated operations with its own protections. A
   revocation purges every window, open details included, plants the
   persisted tombstone (`diskTomb`, which lives in the journal store and
   never rotates), and sends the purge. A promoted window reads the
   persisted tombstone — not its live machine state — before it serves, and
   otherwise adopts the scope from disk without writing. Window w1 can open
   r1's detail; a removed open parent keeps its detail, marked "probing"
   until a byIds probe answers "deleted" or "moved", until the window closes
   it; an unauthenticated probe answer leaves the mark. Eviction keeps an
   open row with no mark. `SibMark` plants a second window's `removedRows`
   entry on the one disk table; a boot that replaces the whole slice wipes
   it, and only targeted key deletes keep it.

   The outbox is in IndexedDB and the rows are in another store. A Dexie
   commit reads the outbox inside its own transaction (Commit). A SQLite
   commit cannot: it reads the outbox first (CommitStart), then writes
   (CommitWrite); an enqueue that lands in between is caught by the re-read
   after the transaction, which writes a deleted protected row back with a
   deferral (SqliteRestores). Either commit reports a protection that only
   its read saw back into the host's memory, as a deferral, and re-checks
   after the commit the rows it kept or deferred: one whose protection
   retired while the commit ran is removed at once (PostCommitRecheck),
   else its deferral strands. `SwitchAcct` is an account switch; it may
   fire between CommitStart and CommitWrite, and a commit that re-checks
   its fence aborts with no writes (FenceCommit).

   The SQLite file rotates to a fresh, empty generation (the SQLite cache
   spec's contract, rule 3). Rotate models it: it empties the file in any
   machine state, a revoked scope included, and leaves the scope unbacked.
   The persisted tombstone survives it. On the new generation's ready, and
   before any other commit, the host writes every protected outbox row into
   the file (Recover); under RotationRefill the machine also clears its
   cursor (wcur[host] <- -1) so its next commit refills the complete
   settled row set and the cursor into the new file together. Inside the
   gap, before Recover, a reload takes a protected row from the outbox,
   not only from the empty file (HydrateReplay). Without the refill rule
   the liveness flush writes the memory cursor into the fresh file
   (CursorFlush) and a reload then serves a caught-up cursor over a file
   that lacks the rows.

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
          RotationRefill,          \* a generation rotation clears the scope's cursor; the next commit refills rows and cursor together
          DiskTombstone,           \* promotion reads the persisted tombstone, not the live machine state
          HydrateReplay,           \* a reload inside the rotation gap replays protected rows from the outbox
          FenceCommit,             \* a commit re-checks its account fence before it writes
          TargetedBootDelete,      \* a boot deletes another window's stale entries by key, never by a whole-slice replace
          ProbeAuth,               \* an unauthenticated probe answer leaves the mark and asks again
          Budget                   \* number of environment events

Rows == {"r1", "r2"}
Windows == {"w1", "w2"}
Other(w) == IF w = "w1" THEN "w2" ELSE "w1"

VARIABLES
  home, ver, access, budget, st,
  host, held, dirty, knows, deferred, wcur, disk, diskDef, diskCur, rotated, diskTomb, repOps, repCur,
  acct, sibMark, sibWiped,
  openR1, detR1, markR1, probe,
  commitOpen, readProt, readAcct

server == <<home, ver, access>>
stores == <<host, held, dirty, knows, deferred, wcur, disk, diskDef, diskCur, rotated, diskTomb, repOps, repCur, acct, sibMark, sibWiped>>
detail == <<openR1, detR1, markR1, probe>>
twoPhase == <<commitOpen, readProt, readAcct>>
vars == <<server, budget, st, stores, detail, twoPhase>>

NoRows == [r \in Rows |-> FALSE]
NoOps == [r \in Rows |-> "none"]
InA(r) == home[r] = "A"
OldAcct == acct = 0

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
  /\ diskTomb = FALSE
  /\ repOps = NoOps
  /\ repCur = -1
  /\ acct = 0
  /\ sibMark = FALSE
  /\ sibWiped = FALSE
  /\ openR1 = FALSE
  /\ detR1 = FALSE
  /\ markR1 = "none"
  /\ probe = "none"
  /\ commitOpen = FALSE
  /\ readProt = NoRows
  /\ readAcct = 0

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
(* A row the file lacks while no commit backs it (a fresh generation, or a
   purged, not-yet-refilled scope): hydration replays it from the outbox. *)
InGap(r) == HydrateReplay /\ Prot(r) /\ (rotated \/ diskCur = -1)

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
  /\ acct = 0
  /\ probe = "sent"
  /\ probe' = IF home["r1"] = "X" THEN "deleted" ELSE "moved"
  /\ UNCHANGED <<server, budget, st, stores, openR1, detR1, markR1, twoPhase>>

(* The probe can also come back unauthenticated: a token refresh. It only
   answers a probe in flight. *)
UnauthProbe ==
  /\ acct = 0
  /\ probe = "sent"
  /\ Spend
  /\ probe' = "unauth"
  /\ UNCHANGED <<server, st, stores, openR1, detR1, markR1, twoPhase>>

(* The probe answer marks the detail only if the detail still waits for it.
   An unauthenticated answer leaves the mark and asks again (ProbeAuth);
   without the guard it reads as "deleted". *)
ProbeReply ==
  /\ acct = 0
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
  /\ acct = 0
  /\ home[r] \in {"A", "B"}
  /\ Spend
  /\ home' = [home EXCEPT ![r] = IF @ = "A" THEN "B" ELSE "A"]
  /\ ver' = ver + 1
  /\ UNCHANGED <<access, st, stores, detail, twoPhase>>

Delete(r) ==
  /\ acct = 0
  /\ home[r] \in {"A", "B"}
  /\ Spend
  /\ home' = [home EXCEPT ![r] = "X"]
  /\ ver' = ver + 1
  /\ UNCHANGED <<access, st, stores, detail, twoPhase>>

Revoke ==
  /\ acct = 0
  /\ access
  /\ Spend
  /\ access' = FALSE
  /\ UNCHANGED <<home, ver, st, stores, detail, twoPhase>>

Restore ==
  /\ acct = 0
  /\ ~access
  /\ Spend
  /\ access' = TRUE
  /\ UNCHANGED <<home, ver, st, stores, detail, twoPhase>>

(* ---------------- Host ---------------- *)

(* One exact commit up to `ver`. A row that left A is removed either by a
   log delete or by a settle prune; both paths are possible. The commit
   writes the complete settled row set: every row it holds after the commit
   goes to the disk, so a commit into a fresh file restores them all. The
   commit reports a protection that only its read saw back into the host's
   memory: the row stays there too, with a deferral. *)
Commit ==
  /\ OldAcct
  /\ st = "live"
  /\ access
  /\ ~diskTomb
  /\ wcur[host] < ver
  /\ \E viaPrune \in [Rows -> BOOLEAN] :
       LET kind == [r \in Rows |->
                      IF InA(r) THEN "up"
                      ELSE IF held[host][r] THEN (IF viaPrune[r] THEN "prune" ELSE "del")
                      ELSE "none"]
           keep(r) == ProtectDirty /\ (Knows(host, r) \/ DiskProt(r)) /\ held[host][r]
           diskKeep(r) == ProtectDirty /\ DiskProt(r) /\ (disk[r] \/ rotated)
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
                      [] kind[r] = "none" -> diskKeep(r)
                      [] OTHER -> IF onDisk(r) THEN diskKeep(r) \/ newHeld[r] ELSE disk[r]]
       /\ diskDef' = [r \in Rows |->
                       CASE kind[r] = "up" -> FALSE
                         [] kind[r] = "none" -> diskKeep(r)
                         [] OTHER -> IF onDisk(r) THEN diskKeep(r) \/ newHeld[r] ELSE diskDef[r]]
       /\ diskCur' = ver
       /\ repOps' = [r \in Rows |->
                       IF kind[r] = "up" THEN "up"
                       ELSE IF kind[r] \in {"del", "prune"} /\ sent(r) THEN "rm"
                       ELSE repOps[r]]
       /\ repCur' = ver
       /\ rotated' = FALSE
       /\ DetailStep(host, newHeld["r1"])
  /\ UNCHANGED <<server, budget, st, host, dirty, knows, twoPhase, diskTomb, acct, sibMark, sibWiped>>

(* The SQLite commit: the outbox is read in IndexedDB before the
   transaction (CommitStart), and the account fence is captured with it.
   Other windows can write in between. *)
CommitStart ==
  /\ OldAcct
  /\ st = "live"
  /\ access
  /\ ~diskTomb
  /\ wcur[host] < ver
  /\ ~commitOpen
  /\ commitOpen' = TRUE
  /\ readProt' = [r \in Rows |-> Prot(r)]
  /\ readAcct' = acct
  /\ UNCHANGED <<server, budget, st, stores, detail>>

(* ...and the transaction (CommitWrite) keeps a row on what the read saw
   (readProt) and on what the host knows since, never on the live
   protection: the disk decision is made from the read. The commit
   re-checks its account fence first: a switch between the read and the
   transaction aborts it with no writes (FenceCommit). The re-check after
   the transaction (PostCommitRecheck) removes at once a row it kept or
   deferred whose protection retired while the commit ran, and under
   SqliteRestores writes back a row the transaction deleted that the
   re-read finds protected. *)
CommitWrite ==
  /\ commitOpen
  /\ st = "live"
  /\ access
  /\ wcur[host] < ver
  /\ IF FenceCommit /\ readAcct # acct THEN
       commitOpen' = FALSE
       /\ UNCHANGED <<server, budget, st, stores, detail, readProt, readAcct>>
     ELSE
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
                diskKeep(r) == ProtectDirty /\ (disk[r] \/ rotated) /\ (seen(r) \/ restore(r)) /\ ~stranded(r)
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
                           [] kind[r] = "none" -> diskKeep(r)
                           [] OTHER -> IF onDisk(r) THEN diskKeep(r) \/ newHeld[r] ELSE disk[r]]
            /\ diskDef' = [r \in Rows |->
                            CASE kind[r] = "up" -> FALSE
                              [] kind[r] = "none" -> diskKeep(r)
                              [] OTHER -> IF onDisk(r) THEN diskKeep(r) \/ newHeld[r] ELSE diskDef[r]]
            /\ diskCur' = ver
            /\ repOps' = [r \in Rows |->
                            IF kind[r] = "up" THEN "up"
                            ELSE IF kind[r] \in {"del", "prune"} /\ sent(r) THEN "rm"
                            ELSE repOps[r]]
            /\ repCur' = ver
            /\ rotated' = FALSE
            /\ DetailStep(host, newHeld["r1"])
       /\ UNCHANGED <<server, budget, st, host, dirty, knows, readProt, readAcct, acct, diskTomb, sibMark, sibWiped>>

(* The server refuses the scope: purge the host and its disk, plant the
   persisted tombstone (st = "revoked", diskTomb), and send the purge. *)
Refuse ==
  /\ OldAcct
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
  /\ diskTomb' = TRUE
  /\ repOps' = [r \in Rows |-> "rv"]
  /\ repCur' = -1
  /\ PurgeDetailOn(host)
  /\ knows' = [v \in Windows |-> [r \in Rows |->
                  knows[v][r] /\ \E u \in Windows : u # host /\ dirty[u][r]]]
  /\ commitOpen' = FALSE
  /\ rotated' = FALSE
  /\ UNCHANGED <<server, budget, host, readProt, readAcct, acct, sibMark, sibWiped>>

(* The replication channel is ordered; the model merges operations per row,
   so a purge must reach the follower before the next operation.
   Resubscribe is the authorized resubscribe; the tombstone stays until the
   authorized head (Authorize) clears it. *)
Resubscribe ==
  /\ OldAcct
  /\ st \in {"evicted", "revoked"}
  /\ access
  /\ \A r \in Rows : repOps[r] # "rv"
  /\ Spend
  /\ st' = "live"
  /\ commitOpen' = FALSE
  /\ UNCHANGED <<server, stores, detail, readProt, readAcct>>

(* CLEAR_DENIAL (5.3): the entry leaves the revoked state on a scope_added
   event, and the tombstone stays until an authorized head. *)
ClearDenial ==
  /\ OldAcct
  /\ st = "revoked"
  /\ access
  /\ st' = "live"
  /\ UNCHANGED <<server, budget, host, held, dirty, knows, deferred, wcur,
                 disk, diskDef, diskCur, rotated, diskTomb, repOps, repCur,
                 detail, twoPhase, sibMark, sibWiped, acct>>

(* The first authorized head after a resubscribe clears the tombstone. *)
Authorize ==
  /\ OldAcct
  /\ st = "live"
  /\ access
  /\ diskTomb
  /\ diskTomb' = FALSE
  /\ UNCHANGED <<server, budget, st, host, held, dirty, knows, deferred, wcur,
                 disk, diskDef, diskCur, rotated, repOps, repCur,
                 detail, twoPhase, sibMark, sibWiped, acct>>

(* Eviction removes the scope's rows on every window; a dirty row and a row
   whose detail is open stay with a deferred removal and no mark. *)
Evict ==
  LET pinned(r) == r = "r1" /\ host = "w1" /\ openR1
      keep(r) == held[host][r] /\ (Knows(host, r) \/ pinned(r))
      diskKeep(r) == (disk[r] \/ rotated) /\ (DiskProt(r) \/ pinned(r)) IN
  /\ OldAcct
  /\ st = "live"
  /\ ~diskTomb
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
  /\ UNCHANGED <<server, host, dirty, knows, readProt, readAcct, diskTomb, acct, sibMark, sibWiped, rotated>>

(* A generation rotation (the SQLite cache contract, rule 3): the worker
   crashed or a sibling rotated, and the window's next file is fresh and
   empty. Rotate empties the file in any machine state, a revoked scope
   included; the persisted tombstone and the sibling's entry live in the
   journal store and survive. The scope's cursor is not written, and under
   RotationRefill the machine clears it (wcur[host] <- -1): its next commit
   comes from a fresh read and writes the complete settled row set and the
   cursor into the new file together. Without the rule the window keeps
   serving from its memory cursor and the liveness flush may write it into
   the fresh file (CursorFlush). *)
Rotate ==
  /\ OldAcct
  /\ Spend
  /\ disk' = NoRows
  /\ diskDef' = NoRows
  /\ diskCur' = -1
  /\ rotated' = TRUE
  /\ wcur' = IF RotationRefill THEN [wcur EXCEPT ![host] = -1] ELSE wcur
  /\ commitOpen' = FALSE
  /\ UNCHANGED <<server, st, host, held, dirty, knows, deferred, repOps, repCur,
                 detail, readProt, readAcct, diskTomb, acct, sibMark, sibWiped>>

(* The rule-5 recovery: on the new generation's ready, before any other
   commit, the host writes every protected outbox row into the file. *)
Recover ==
  /\ OldAcct
  /\ rotated
  /\ Spend
  /\ disk' = [r \in Rows |-> Prot(r)]
  /\ diskDef' = [r \in Rows |-> Prot(r) /\ diskDef[r]]
  /\ rotated' = FALSE
  /\ UNCHANGED <<server, st, host, held, dirty, knows, deferred, wcur, diskCur,
                 repOps, repCur, detail, twoPhase, diskTomb, acct, sibMark, sibWiped>>

CursorFlush ==
  /\ OldAcct
  /\ ~RotationRefill
  /\ rotated
  /\ diskCur' = wcur[host]
  /\ UNCHANGED <<server, budget, st, host, held, dirty, knows, deferred, wcur,
                 disk, diskDef, rotated, diskTomb, repOps, repCur, acct,
                 sibMark, sibWiped, detail, readProt, readAcct, commitOpen>>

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
  /\ OldAcct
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
  /\ disk' = [r \in Rows |-> IF DiskTombstone /\ repOps[r] = "rv" THEN FALSE ELSE disk[r]]
  /\ diskDef' = [r \in Rows |-> IF DiskTombstone /\ repOps[r] = "rv" THEN FALSE ELSE diskDef[r]]
  /\ UNCHANGED <<server, budget, st, host, diskCur, repCur, twoPhase, rotated,
                 diskTomb, acct, sibMark, sibWiped>>

(* ---------------- Windows and roles ---------------- *)

(* A local write. The host persists the written row: its own write through
   its write-through, a follower's write when the follower's mut arrives
   (taken here as one step). A row the host no longer holds is persisted
   with a deferred removal. *)
LocalWrite(w, r) ==
  /\ OldAcct
  /\ st # "revoked"
  /\ ~diskTomb
  /\ held[w][r]
  /\ ~dirty[w][r]
  /\ ~(w = "w1" /\ r = "r1" /\ markR1 # "none")
  /\ Spend
  /\ dirty' = [dirty EXCEPT ![w][r] = TRUE]
  /\ knows' = [knows EXCEPT ![w][r] = TRUE]
  /\ disk' = [disk EXCEPT ![r] = TRUE]
  /\ diskDef' = [diskDef EXCEPT ![r] = IF held[host][r] THEN deferred[host][r] ELSE TRUE]
  /\ UNCHANGED <<server, st, host, held, deferred, wcur, diskCur, repOps, repCur,
                 detail, twoPhase, rotated, diskTomb, acct, sibMark, sibWiped>>

(* The enqueue broadcast on the outbox channel reaches another window. *)
EnqueueSeen(w, r) ==
  /\ OldAcct
  /\ Prot(r)
  /\ ~knows[w][r]
  /\ knows' = [knows EXCEPT ![w][r] = TRUE]
  /\ UNCHANGED <<server, budget, st, host, held, dirty, deferred, wcur, disk, diskDef,
                 diskCur, repOps, repCur, detail, twoPhase, rotated, diskTomb,
                 acct, sibMark, sibWiped>>

(* The write settles, accepted or rejected, and its outbox entry retires.
   Every window watches the shared outbox; a removal deferred on any window
   applies once no unsent write protects the row. *)
Ack(w, r) ==
  LET stillProt == \E v \in Windows : v # w /\ dirty[v][r]
      release(v) == deferred[v][r] /\ ~stillProt /\ ~Pinned(v, r)
  IN
  /\ OldAcct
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
  /\ UNCHANGED <<server, budget, st, host, wcur, diskCur, repOps, repCur, twoPhase,
                 rotated, diskTomb, acct, sibMark, sibWiped>>

Open ==
  /\ OldAcct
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
  /\ OldAcct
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
  /\ UNCHANGED <<server, budget, st, host, dirty, knows, wcur, diskCur, repOps, repCur,
                 probe, twoPhase, rotated, diskTomb, acct, sibMark, sibWiped>>

(* The sibling tab plants a removedRows entry on the one disk table. *)
SibMark ==
  /\ OldAcct
  /\ ~sibMark
  /\ Spend
  /\ sibMark' = TRUE
  /\ UNCHANGED <<server, st, host, held, dirty, knows, deferred, wcur, disk, diskDef,
                 diskCur, rotated, diskTomb, repOps, repCur, detail, twoPhase, acct, sibWiped>>

(* The host loses its lock and the other window is promoted. It writes no
   rows except those it keeps for its own unsent writes, with a deferral.
   The promotion reads the persisted tombstone (diskTomb), not the live
   machine state: a scope whose tombstone stands is purged first, whatever
   the promoted window's own machine says. Otherwise the promoted window
   adopts the scope's rows, deferrals and cursor from disk (the old host
   wrote them before it published), replays a protected row from the
   outbox inside the rotation gap, reseeds its outbox knowledge, and
   merges: a row that its own pending locks or its open page hold stays,
   with a deferred removal when the disk no longer has it (an evicted
   scope's row is not probed); the demoted window resyncs from it. *)
Failover ==
  LET f == Other(host)
      revokedNow == IF DiskTombstone THEN diskTomb ELSE st = "revoked"
      purge == revokedNow /\ PromoteAppliesTombstone
      fromDisk == [r \in Rows |-> (disk[r] /\ (~diskDef[r] \/ Prot(r))) \/ InGap(r)]
      ownKeep(r) == held[f][r] /\ (dirty[f][r] \/ Pinned(f, r))
      adopted == [r \in Rows |-> fromDisk[r] \/ ownKeep(r)]
      keepDef(r) == adopted[r] /\ ((Prot(r) /\ diskDef[r]) \/ (ownKeep(r) /\ ~fromDisk[r]))
      keepWrite(r) == ~purge /\ st # "revoked" /\ held[f][r] /\ dirty[f][r] /\ ~fromDisk[r]
  IN
  /\ OldAcct
  /\ Spend
  /\ host' = f
  /\ held' = IF purge THEN [held EXCEPT ![f] = NoRows]
             ELSE IF st = "revoked" THEN held
             ELSE [held EXCEPT ![f] = adopted]
  /\ dirty' = IF purge THEN [dirty EXCEPT ![f] = NoRows] ELSE dirty
  /\ deferred' = IF purge THEN [deferred EXCEPT ![f] = NoRows]
                 ELSE IF st = "revoked" THEN deferred
                 ELSE [deferred EXCEPT ![f] = [r \in Rows |-> keepDef(r)]]
  /\ wcur' = IF purge THEN [wcur EXCEPT ![f] = -1]
             ELSE IF st = "revoked" THEN wcur
             ELSE [wcur EXCEPT ![f] = diskCur]
  /\ disk' = [r \in Rows |-> IF purge THEN FALSE ELSE disk[r] \/ keepWrite(r)]
  /\ diskDef' = [r \in Rows |-> IF purge THEN FALSE ELSE diskDef[r] \/ keepWrite(r)]
  /\ repOps' = IF purge THEN [r \in Rows |-> "rv"]
               ELSE IF st = "revoked"
                    THEN [r \in Rows |-> IF held[f][r] /\ ~deferred[f][r] THEN "up" ELSE "rm"]
               ELSE [r \in Rows |-> IF adopted[r] /\ ~keepDef(r) THEN "up" ELSE "rm"]
  /\ repCur' = IF purge THEN -1
               ELSE IF st = "revoked" THEN wcur[f]
               ELSE diskCur
  /\ IF purge THEN PurgeDetailOn(f)
     ELSE IF st = "revoked" THEN UNCHANGED detail
     ELSE DetailStep(f, adopted["r1"])
  /\ knows' = [knows EXCEPT ![f] = [r \in Rows |-> Prot(r)]]
  /\ UNCHANGED <<sibMark, sibWiped>>
  /\ commitOpen' = FALSE
  /\ UNCHANGED <<server, st, diskCur, readProt, readAcct, acct, diskTomb, rotated>>

(* The host window reloads its rows from disk; its unsent writes stay in the
   outbox (sent to the server) and keep their pending locks. Inside the
   rotation gap, before the recovery has run, it replays a protected row
   from the outbox (HydrateReplay). When its outbox protection is ready
   (seeded from the shared outbox), a deferred removal that no unsent write
   protects applies. The boot sweep of removedRows deletes stale entries by
   key: a whole-slice replace would wipe the sibling tab's live entry
   (TargetedBootDelete). A tombstoned scope's entry is dropped at boot, and
   the persisted tombstone purges the reloaded window and its disk. The
   follower resyncs; in a revoked scope the tombstone sends the purge
   again. *)
Reload ==
  LET tombNow == DiskTombstone /\ diskTomb
      newHeld == IF tombNow THEN NoRows
                 ELSE [r \in Rows |-> (disk[r] /\ (~diskDef[r] \/ Prot(r))) \/ InGap(r)]
      keepDef(r) == newHeld[r] /\ Prot(r) /\ (diskDef[r] \/ ~disk[r])
      sweep == IF TargetedBootDelete THEN (IF tombNow THEN FALSE ELSE sibMark) ELSE FALSE
  IN
  /\ OldAcct
  /\ Spend
  /\ held' = [held EXCEPT ![host] = newHeld]
  /\ deferred' = [deferred EXCEPT ![host] = [r \in Rows |-> keepDef(r)]]
  /\ dirty' = IF tombNow THEN [dirty EXCEPT ![host] = NoRows] ELSE dirty
  /\ wcur' = [wcur EXCEPT ![host] = diskCur]
  /\ IF tombNow THEN /\ disk' = NoRows /\ diskDef' = NoRows
     ELSE /\ disk' = newHeld /\ diskDef' = [r \in Rows |-> keepDef(r)]
  /\ sibMark' = sweep
  /\ sibWiped' = IF ~TargetedBootDelete /\ sibMark /\ ~diskTomb THEN TRUE ELSE sibWiped
  /\ repOps' = [r \in Rows |->
                  IF tombNow \/ st = "revoked" THEN "rv"
                  ELSE IF newHeld[r] /\ ~keepDef(r) THEN "up" ELSE "rm"]
  /\ repCur' = diskCur
  /\ IF host = "w1" THEN /\ openR1' = FALSE /\ detR1' = FALSE /\ markR1' = "none"
                        /\ UNCHANGED probe
     ELSE UNCHANGED detail
  /\ knows' = [knows EXCEPT ![host] = [r \in Rows |-> Prot(r)]]
  /\ commitOpen' = FALSE
  /\ UNCHANGED <<server, st, host, dirty, diskCur, readProt, readAcct, acct, rotated, diskTomb>>

(* A follower window reloads: its rows come from the shared disk (its
   unsent writes stay in the outbox and keep their pending locks, but their
   row data comes from disk), then it asks the host for a snapshot. The
   boot sweep and the replay are the host reload's. *)
FollowerReload ==
  LET f == Other(host)
      tombNow == DiskTombstone /\ diskTomb
      newHeld == IF tombNow THEN NoRows
                 ELSE [r \in Rows |-> (disk[r] /\ (~diskDef[r] \/ Prot(r))) \/ InGap(r)]
      keepDef(r) == newHeld[r] /\ Prot(r) /\ (diskDef[r] \/ ~disk[r])
      sweep == IF TargetedBootDelete THEN (IF tombNow THEN FALSE ELSE sibMark) ELSE FALSE
  IN
  /\ OldAcct
  /\ st # "revoked"
  /\ Spend
  /\ held' = [held EXCEPT ![f] = newHeld]
  /\ deferred' = [deferred EXCEPT ![f] = [r \in Rows |-> keepDef(r)]]
  /\ dirty' = IF tombNow THEN [dirty EXCEPT ![f] = NoRows] ELSE dirty
  /\ knows' = [knows EXCEPT ![f] = [r \in Rows |-> Prot(r)]]
  /\ wcur' = [wcur EXCEPT ![f] = diskCur]
  /\ sibMark' = sweep
  /\ sibWiped' = IF ~TargetedBootDelete /\ sibMark /\ ~diskTomb THEN TRUE ELSE sibWiped
  /\ repOps' = [r \in Rows |-> IF held[host][r] /\ ~deferred[host][r] THEN "up" ELSE "rm"]
  /\ repCur' = wcur[host]
  /\ IF f = "w1" THEN /\ openR1' = FALSE /\ detR1' = FALSE /\ markR1' = "none"
                     /\ UNCHANGED probe
     ELSE UNCHANGED detail
  /\ commitOpen' = FALSE
  /\ UNCHANGED <<server, st, host, dirty, disk, diskDef, diskCur, readProt, readAcct,
                 acct, rotated, diskTomb>>

(* An account switch: the machine state, the store, the cursor and the
   marks clear; the fresh account's file is empty. The switch may land
   between a commit's read and its transaction, and the commit's fence is
   what stops it from writing the old account's rows into the new file. *)
SwitchAcct ==
  /\ acct = 0
  /\ Spend
  /\ acct' = 1
  /\ st' = "live"
  /\ held' = [w \in Windows |-> NoRows]
  /\ dirty' = [w \in Windows |-> NoRows]
  /\ deferred' = [w \in Windows |-> NoRows]
  /\ knows' = [w \in Windows |-> NoRows]
  /\ wcur' = [w \in Windows |-> -1]
  /\ disk' = NoRows
  /\ diskDef' = NoRows
  /\ diskCur' = -1
  /\ rotated' = FALSE
  /\ diskTomb' = FALSE
  /\ repOps' = NoOps
  /\ repCur' = -1
  /\ sibMark' = FALSE
  /\ sibWiped' = FALSE
  /\ openR1' = FALSE
  /\ detR1' = FALSE
  /\ markR1' = "none"
  /\ UNCHANGED <<server, host, probe, commitOpen, readProt, readAcct>>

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
  \/ Recover
  \/ CursorFlush
  \/ ClearDenial
  \/ Authorize
  \/ FollowerApply
  \/ \E w \in Windows, r \in Rows : LocalWrite(w, r) \/ Ack(w, r) \/ EnqueueSeen(w, r)
  \/ Open
  \/ Close
  \/ SibMark
  \/ SwitchAcct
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

(* While the persisted tombstone stands, the scope's writes are refused and
   the purge may drop a window's row with an unsent write on it; the outbox
   entry stays and fails closed. *)
NoLostLocalWrites ==
  ~diskTomb => \A w \in Windows, r \in Rows : dirty[w][r] => held[w][r]

DetailHonest ==
  /\ (detR1 /\ ~held["w1"]["r1"]) => (openR1 /\ markR1 # "none")
  /\ markR1 # "none" => (detR1 /\ openR1 /\ ~held["w1"]["r1"])
  /\ markR1 = "deleted" => home["r1"] = "X"

(* The persisted tombstone, not the live machine state, is what keeps a
   revoked scope's rows unserved: a promoted window that reads the machine
   state can adopt and serve them after ClearDenial. *)
RevokedGone ==
  (diskTomb /\ repOps = NoOps) =>
    /\ \A w \in Windows, r \in Rows : ~held[w][r]
    /\ \A r \in Rows : ~disk[r]
    /\ ~detR1

(* An account switch clears the store, the file and the marks; only an
   unfenced commit can put the old account's rows back. *)
SwitchClean ==
  acct = 1 =>
    /\ \A w \in Windows, r \in Rows : ~held[w][r]
    /\ \A r \in Rows : ~disk[r] /\ ~diskDef[r]
    /\ ~sibMark
    /\ diskCur = -1

(* A boot never wipes a live entry that another tab holds on the one disk
   table: it deletes stale entries by key. *)
NoSiblingWipe == ~sibWiped
====

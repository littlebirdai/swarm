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
   persisted tombstone (`diskTomb`, a `meta` row of the file itself),
   and sends the purge. A promoted window reads the
   persisted tombstone — not its live machine state — before it serves, and
   otherwise adopts the scope from disk without writing.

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
   its fence aborts with no writes (FenceCommit). A rotation of the
   generation within the same account does not abort a two-phase commit:
   its write lands in the published generation, rows only, no cursor row
   (readGen carries the generation the read saw).

   The SQLite file rotates by prepare, then publish (the SQLite cache
   spec's round 11): the rotating window fills the next generation in
   one SQLite transaction, before it publishes it, and the prepare
   copies its source from generation g on disk - the protected rows,
   the tombstones and the deferred removals. Rotate models it: the fresh
   generation holds the protected rows of g; a reader never sees an
   unprepared file, and a reload before the publish opens the old
   generation. The scope's cursor is not copied: the scope is unbacked
   in the new generation, the machine clears its cursor, and its next
   commit is the settle that refills the complete settled row set and
   the cursor together. Each rotation raises `gen`; the guard that a
   generation is never published unprepared is #381's model
   (SqliteFlush), which this spec cites.

   Promotion is the failover. It reads the disk once (PromoteBegin:
   promDisk, promDiskDef, promCur, promGen), then merges (PromoteEnd).
   After every await it re-checks the generation: a rotation between the
   read and the merge restarts the promotion from the read (PromoteEnd
   clears promoteOpen and changes nothing; the next PromoteBegin
   re-reads). The promoted window reads the persisted tombstone
   (diskTomb) - not its live machine state - to decide a revoked scope.
   No replay exists: a published generation is always prepared. Window
   w1 can open
   r1's detail; a removed open parent keeps its detail, marked "probing"
   until a byIds probe answers "deleted" or "moved", until the window closes
   it; an unauthenticated probe answer leaves the mark. Eviction keeps an
   open row with no mark. `SibMark` plants a second window's `removedRows`
   entry on the one disk table; a boot that replaces the whole slice
   deletes every key the incoming set lacks, the sibling's live entry
   included, and only targeted key deletes keep it (NoSiblingWipe reads
   the disk key set, not a flag).

   Each guard CONSTANT, set to FALSE, must give the counterexample named in
   expectations.json. *)
EXTENDS Integers

CONSTANTS PersistPrune,            \* a prune is written to disk with the cursor
          ReplicateRemoval,        \* a prune is replicated to the follower
          ProtectDirty,            \* the host defers removal of a dirty row
          ProbeFence,              \* a probe answer applies only to the removal that sent it
          FollowerPurgesPinned,    \* a replicated revocation drops open details
          PromoteAppliesTombstone, \* a promoted window applies a persisted revocation
          DiskChecksOutbox,        \* a Dexie disk delete re-reads the shared outbox in its transaction
          SqliteRestores,          \* after a two-phase commit, a row that a late enqueue protects is written back
          PostCommitRecheck,       \* after a commit, a kept or deferred row whose protection retired is removed at once
          DiskTombstone,           \* promotion reads the persisted tombstone, not the live machine state
          FenceCommit,             \* a commit re-checks its account fence before it writes
          TargetedBootDelete,      \* a boot deletes another window's stale entries by key, never by a whole-slice replace
          ProbeAuth,               \* an unauthenticated probe answer leaves the mark and asks again
          Budget                   \* number of environment events

Rows == {"r1", "r2"}
Windows == {"w1", "w2"}
Other(w) == IF w = "w1" THEN "w2" ELSE "w1"

VARIABLES
  home, ver, access, budget, st,
  host, held, dirty, knows, deferred, wcur, disk, diskDef, diskCur, rotated, gen,
  diskTomb, repOps, repCur, dropped,   \* a revoke or a rotation removed the row's local backing
  acct, sibMarked, diskMarks,
  openR1, detR1, markR1, probe,
  commitOpen, readProt, readAcct, readGen,
  promoteOpen, promDisk, promDiskDef, promCur, promGen

server == <<home, ver, access>>
stores == <<host, held, dirty, knows, deferred, wcur, disk, diskDef, diskCur, rotated, gen,
            diskTomb, repOps, repCur, dropped, acct, sibMarked, diskMarks>>
detail == <<openR1, detR1, markR1, probe>>
twoPhase == <<commitOpen, readProt, readAcct, readGen>>
promotion == <<promoteOpen, promDisk, promDiskDef, promCur, promGen>>
vars == <<server, budget, st, stores, detail, twoPhase, promotion>>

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
  /\ gen = 0
  /\ diskTomb = FALSE
  /\ repOps = NoOps
  /\ repCur = -1
  /\ dropped = NoRows
  /\ acct = 0
  /\ sibMarked = NoRows
  /\ diskMarks = NoRows
  /\ openR1 = FALSE
  /\ detR1 = FALSE
  /\ markR1 = "none"
  /\ probe = "none"
  /\ commitOpen = FALSE
  /\ readProt = NoRows
  /\ readAcct = 0
  /\ readGen = 0
  /\ promoteOpen = FALSE
  /\ promDisk = NoRows
  /\ promDiskDef = NoRows
  /\ promCur = -1
  /\ promGen = 0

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
      /\ UNCHANGED <<openR1, detR1, promDisk, promDiskDef, promCur, promGen, promoteOpen, readGen, dropped >>
    ELSE
      /\ detR1' = FALSE
      /\ UNCHANGED <<openR1, markR1, probe, promDisk, promDiskDef, promCur, promGen, promoteOpen, readGen, dropped >>
  ELSE IF w = "w1" /\ ~held["w1"]["r1"] /\ has THEN
    /\ markR1' = "none"
    /\ UNCHANGED <<openR1, detR1, probe, promDisk, promDiskDef, promCur, promGen, promoteOpen, readGen, dropped >>
  ELSE UNCHANGED detail

PurgeDetailOn(w) ==
  IF w = "w1" THEN /\ openR1' = FALSE /\ detR1' = FALSE /\ markR1' = "none"
                   /\ UNCHANGED probe
  ELSE UNCHANGED detail

ProbeServe ==
  /\ acct = 0
  /\ probe = "sent"
  /\ probe' = IF home["r1"] = "X" THEN "deleted" ELSE "moved"
  /\ UNCHANGED <<server, budget, st, stores, openR1, detR1, markR1, twoPhase, promDisk, promDiskDef, promCur, promGen, promoteOpen, readGen, dropped >>

(* The probe can also come back unauthenticated: a token refresh. It only
   answers a probe in flight. *)
UnauthProbe ==
  /\ acct = 0
  /\ probe = "sent"
  /\ Spend
  /\ probe' = "unauth"
  /\ UNCHANGED <<server, st, stores, openR1, detR1, markR1, twoPhase, promDisk, promDiskDef, promCur, promGen, promoteOpen, readGen, dropped >>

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
  /\ UNCHANGED <<server, budget, st, stores, openR1, detR1, twoPhase, promDisk, promDiskDef, promCur, promGen, promoteOpen, readGen, dropped >>

(* ---------------- Server ---------------- *)

Move(r) ==
  /\ acct = 0
  /\ home[r] \in {"A", "B"}
  /\ Spend
  /\ home' = [home EXCEPT ![r] = IF @ = "A" THEN "B" ELSE "A"]
  /\ ver' = ver + 1
  /\ UNCHANGED <<access, st, stores, detail, twoPhase, promDisk, promDiskDef, promCur, promGen, promoteOpen, readGen, dropped >>

Delete(r) ==
  /\ acct = 0
  /\ home[r] \in {"A", "B"}
  /\ Spend
  /\ home' = [home EXCEPT ![r] = "X"]
  /\ ver' = ver + 1
  /\ UNCHANGED <<access, st, stores, detail, twoPhase, promDisk, promDiskDef, promCur, promGen, promoteOpen, readGen, dropped >>

Revoke ==
  /\ acct = 0
  /\ access
  /\ Spend
  /\ access' = FALSE
  /\ UNCHANGED <<home, ver, st, stores, detail, twoPhase, promDisk, promDiskDef, promCur, promGen, promoteOpen, readGen, dropped >>

Restore ==
  /\ acct = 0
  /\ ~access
  /\ Spend
  /\ access' = TRUE
  /\ UNCHANGED <<home, ver, st, stores, detail, twoPhase, promDisk, promDiskDef, promCur, promGen, promoteOpen, readGen, dropped >>

(* ---------------- Host ---------------- *)

(* One exact commit up to `ver`, taken by the elected host while it holds
   the lock: no commit runs while a promotion is open (promoteOpen), when
   the old host has lost the lock and the new one has not taken it. A row
   that left A is removed either by a log delete or by a settle prune;
   both paths are possible. The commit
   writes the complete settled row set: every row it holds after the commit
   goes to the disk, so a commit into a fresh file restores them all. The
   commit reports a protection that only its read saw back into the host's
   memory: the row stays there too, with a deferral. *)
Commit ==
  /\ OldAcct
  /\ st = "live"
  /\ access
  /\ ~diskTomb
  /\ ~promoteOpen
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
       /\ dropped' = [r \in Rows |-> IF kind[r] = "up" THEN FALSE ELSE dropped[r]]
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
  /\ UNCHANGED <<server, budget, st, host, dirty, knows, twoPhase, diskTomb, acct, sibMarked, diskMarks,
                gen, promotion, promoteOpen, readGen >>

(* The SQLite commit: the outbox is read in IndexedDB before the
   transaction (CommitStart), and the account fence is captured with it.
   Other windows can write in between; a rotation lands too, and the
   transaction notices it through the generation it read. *)
CommitStart ==
  /\ OldAcct
  /\ st = "live"
  /\ access
  /\ ~diskTomb
  /\ ~promoteOpen
  /\ wcur[host] < ver
  /\ ~commitOpen
  /\ commitOpen' = TRUE
  /\ readProt' = [r \in Rows |-> Prot(r)]
  /\ readAcct' = acct
  /\ readGen' = gen
  /\ UNCHANGED <<server, budget, st, stores, detail, promotion, promoteOpen, dropped >>

(* ...and the transaction (CommitWrite) keeps a row on what the read saw
   (readProt) and on what the host knows since, never on the live
   protection: the disk decision is made from the read. The commit
   re-checks its account fence first: a switch between the read and the
   transaction aborts it with no writes (FenceCommit), and so does an open
   promotion: the demoted window's batch is discarded when it loses the
   lock. A rotation between
   the read and the transaction (#381 round 9, M30, :415) does not abort
   it: the write goes into the new generation, rows only, no cursor row,
   and the scope stays unbacked until its refill. The re-check after
   the transaction (PostCommitRecheck) removes at once a row it kept or
   deferred whose protection retired while the commit ran, and under
   SqliteRestores writes back a row the transaction deleted that the
   re-read finds protected. *)
CommitWrite ==
  /\ commitOpen
  /\ st = "live"
  /\ access
  /\ wcur[host] < ver
  /\ IF (FenceCommit /\ readAcct # acct) \/ promoteOpen THEN
       commitOpen' = FALSE
       /\ UNCHANGED <<server, budget, st, stores, detail, readProt, readAcct, readGen, promDisk, promDiskDef, promCur, promGen, promoteOpen, dropped >>
     ELSE
       /\ commitOpen' = FALSE
       /\ \E viaPrune \in [Rows -> BOOLEAN] :
            LET rotatedMid == readGen # gen
                kind == [r \in Rows |->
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
            /\ wcur' = IF rotatedMid THEN wcur ELSE [wcur EXCEPT ![host] = ver]
            /\ dropped' = [r \in Rows |-> IF kind[r] = "up" /\ ~rotatedMid THEN FALSE ELSE dropped[r]]
            /\ disk' = [r \in Rows |->
                         CASE kind[r] = "up" -> TRUE
                           [] kind[r] = "none" -> diskKeep(r)
                           [] OTHER -> IF onDisk(r) THEN diskKeep(r) \/ newHeld[r] ELSE disk[r]]
            /\ diskDef' = [r \in Rows |->
                            CASE kind[r] = "up" -> FALSE
                              [] kind[r] = "none" -> diskKeep(r)
                              [] OTHER -> IF onDisk(r) THEN diskKeep(r) \/ newHeld[r] ELSE diskDef[r]]
            /\ diskCur' = IF rotatedMid THEN diskCur ELSE ver
            /\ repOps' = [r \in Rows |->
                            IF kind[r] = "up" THEN "up"
                            ELSE IF kind[r] \in {"del", "prune"} /\ sent(r) THEN "rm"
                            ELSE repOps[r]]
            /\ repCur' = IF rotatedMid THEN repCur ELSE ver
            /\ rotated' = rotatedMid
            /\ DetailStep(host, newHeld["r1"])
       /\ UNCHANGED <<server, budget, st, host, dirty, knows, readProt, readAcct, readGen, acct, diskTomb, sibMarked, diskMarks,
                     gen, promotion, promoteOpen >>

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
  /\ dropped' = [r \in Rows |-> TRUE]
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
  /\ UNCHANGED <<server, budget, host, readProt, readAcct, acct, sibMarked, diskMarks,
                gen, promotion, promoteOpen, readGen >>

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
  /\ UNCHANGED <<server, stores, detail, readProt, readAcct, promDisk, promDiskDef, promCur, promGen, promoteOpen, readGen, dropped >>

(* CLEAR_DENIAL (5.3): the entry leaves the revoked state on a scope_added
   event, and the tombstone stays until an authorized head. *)
ClearDenial ==
  /\ OldAcct
  /\ st = "revoked"
  /\ access
  /\ st' = "live"
  /\ UNCHANGED <<server, budget, host, held, dirty, knows, deferred, wcur,
                 disk, diskDef, diskCur, rotated, diskTomb, repOps, repCur, acct,
                 detail, twoPhase, sibMarked, diskMarks, gen, promotion, promoteOpen, readGen, dropped >>

(* The first authorized head after a resubscribe clears the tombstone. *)
Authorize ==
  /\ OldAcct
  /\ st = "live"
  /\ access
  /\ diskTomb
  /\ diskTomb' = FALSE
  /\ UNCHANGED <<server, budget, st, host, held, dirty, knows, deferred, wcur, acct,
                 disk, diskDef, diskCur, rotated, repOps, repCur,
                 detail, twoPhase, sibMarked, diskMarks, gen, promotion, promoteOpen, readGen, dropped >>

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
  /\ UNCHANGED <<server, host, dirty, knows, readProt, readAcct, diskTomb, acct, sibMarked, diskMarks, rotated,
                gen, promotion, promoteOpen, readGen, dropped >>

(* A generation rotation (prepare, then publish: #381 round 10): the
   rotating window fills the next generation from its memory in one
   SQLite transaction, before it publishes it. Rotate models the pair as
   one step: the fresh generation holds the rows the rotating window
   holds (its unsent writes and failed stubs among them - the protected
   rows), the persisted tombstone and the deferred removals; a reader
   never sees an unprepared file, and a reload before the publish opens
   the old generation. The guard that a generation is never published
   unprepared is #381's model (SqliteFlush), which this spec cites. The
   scope's cursor row is not written: the scope is unbacked in the new
   generation, the machine clears its cursor (generationRotated), and
   its next commit is the settle that refills the complete settled row
   set and the cursor together. *)
Rotate ==
  /\ OldAcct
  /\ Spend
  /\ disk' = IF diskTomb THEN NoRows ELSE [r \in Rows |-> held[host][r]]
  /\ diskDef' = IF diskTomb THEN NoRows ELSE deferred[host]
  /\ diskCur' = -1
  /\ rotated' = TRUE
  /\ gen' = gen + 1
  /\ wcur' = [wcur EXCEPT ![host] = -1]
  /\ dropped' = [r \in Rows |-> dropped[r] \/ ~held[host][r]]
  /\ UNCHANGED <<server, st, host, held, dirty, knows, deferred, repOps, repCur,
                 detail, readProt, readAcct, diskTomb, acct, sibMarked, diskMarks,
                 promotion, commitOpen, promoteOpen, readGen >>

(* ---------------- Follower ---------------- *)

FollowerApply ==
  LET f == Other(host)
      keep(r) == Knows(f, r) /\ held[f][r]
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
  /\ dropped' = [r \in Rows |-> IF repOps[r] = "rv" THEN TRUE
                                ELSE IF repOps[r] = "up" THEN FALSE
                                ELSE dropped[r]]
  /\ IF purge /\ FollowerPurgesPinned THEN PurgeDetailOn(f)
     ELSE DetailStep(f, newHeld["r1"])
  /\ knows' = IF purge THEN [v \in Windows |-> [r \in Rows |->
                                knows[v][r] /\ \E u \in Windows : u # f /\ dirty[u][r]]]
             ELSE knows
  /\ disk' = [r \in Rows |-> IF DiskTombstone /\ repOps[r] = "rv" THEN FALSE ELSE disk[r]]
  /\ diskDef' = [r \in Rows |-> IF DiskTombstone /\ repOps[r] = "rv" THEN FALSE ELSE diskDef[r]]
  /\ UNCHANGED <<server, budget, st, host, diskCur, repCur, twoPhase, rotated,
                 diskTomb, acct, sibMarked, diskMarks, gen, promotion, promoteOpen, readGen >>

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
                 detail, twoPhase, rotated, gen, diskTomb, acct, sibMarked, diskMarks,
                 promotion, promoteOpen, readGen, dropped >>

(* The enqueue broadcast on the outbox channel reaches another window. *)
EnqueueSeen(w, r) ==
  /\ OldAcct
  /\ Prot(r)
  /\ ~knows[w][r]
  /\ knows' = [knows EXCEPT ![w][r] = TRUE]
  /\ UNCHANGED <<server, budget, st, host, held, dirty, deferred, wcur, disk, diskDef,
                 diskCur, repOps, repCur, detail, twoPhase, rotated, gen, diskTomb,
                 acct, sibMarked, diskMarks, promotion, promoteOpen, readGen, dropped >>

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
     ELSE UNCHANGED <<disk, diskDef, promDisk, promDiskDef, promCur, promGen, promoteOpen, readGen, dropped >>
  /\ DetailStep("w1", held["w1"]["r1"] /\ ~(r = "r1" /\ release("w1")))
  /\ UNCHANGED <<server, budget, st, host, wcur, diskCur, repOps, repCur, twoPhase,
                 rotated, gen, diskTomb, acct, sibMarked, diskMarks, promotion, promoteOpen, readGen, dropped >>

Open ==
  /\ OldAcct
  /\ held["w1"]["r1"]
  /\ ~openR1
  /\ openR1' = TRUE
  /\ detR1' = TRUE
  /\ markR1' = "none"
  /\ UNCHANGED <<server, budget, st, stores, probe, twoPhase, promotion, promoteOpen, readGen, dropped >>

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
     ELSE UNCHANGED <<disk, diskDef, promDisk, promDiskDef, promCur, promGen, promoteOpen, readGen, dropped >>
  /\ UNCHANGED <<server, budget, st, host, dirty, knows, wcur, diskCur, repOps, repCur,
                 probe, twoPhase, rotated, gen, diskTomb, acct, sibMarked, diskMarks,
                 promotion, promoteOpen, readGen, dropped >>

(* The sibling tab plants a removedRows entry on the one disk table: the
   key set on disk grows with it. A boot that replaces the whole slice
   writes only the booting window's keys, so the sibling's live entry
   leaves the disk set; targeted key deletes leave the set alone. *)
SibMark(r) ==
  /\ OldAcct
  /\ ~sibMarked[r]
  /\ Spend
  /\ sibMarked' = [sibMarked EXCEPT ![r] = TRUE]
  /\ diskMarks' = [diskMarks EXCEPT ![r] = TRUE]
  /\ UNCHANGED <<server, st, host, held, dirty, knows, deferred, wcur, disk, diskDef,
                 diskCur, rotated, gen, diskTomb, repOps, repCur, detail,
                 twoPhase, acct, promotion, promoteOpen, readGen, dropped >>

(* The host loses its lock and the other window is promoted. The promotion
   reads the disk once (PromoteBegin: promDisk, promDiskDef, promCur and
   the generation promGen) and merges from that read (PromoteEnd). The
   merge re-checks the generation: a rotation between the read and the
   merge restarts the promotion from the read (PromoteEnd clears
   promoteOpen and changes nothing; the next PromoteBegin re-reads the
   fresh file), unless the window skips the check (PromoteRegenCheck) and
   merges the stale read over the fresh file. The promotion reads the
   persisted tombstone (diskTomb), not the live machine state: a scope
   whose tombstone stands is dropped first, whatever the promoted window's
   own machine says. It runs the recovery first when the generation lacks
   replay complete (FailoverReplay): the protected rows of host memory go
   into the file and the promoted window holds them. Without that check
   the demoted host's protected row is adopted by no one, and its reload
   drops it. Otherwise the promoted window adopts the scope's rows,
   deferrals and cursor from the read (the old host wrote them before it
   published), reseeds its outbox knowledge, and merges: a row that its
   own pending locks or its open page hold stays, with a deferred removal
   when the disk no longer has it (an evicted scope's row is not probed);
   the demoted window resyncs from it. *)
PromoteBegin ==
  /\ OldAcct
  /\ ~promoteOpen
  /\ Spend
  /\ promoteOpen' = TRUE
  /\ promDisk' = disk
  /\ promDiskDef' = diskDef
  /\ promCur' = diskCur
  /\ promGen' = gen
  /\ UNCHANGED <<server, st, host, held, dirty, knows, deferred, wcur, disk, diskDef,
                 diskCur, rotated, gen, diskTomb, repOps, repCur, detail,
                 twoPhase, acct, sibMarked, diskMarks, promDisk, promDiskDef, promCur, promGen, readGen, dropped >>

PromoteEnd ==
  LET f == Other(host)
      genOK == gen = promGen
      restart == ~genOK
      revokedNow == IF DiskTombstone THEN diskTomb ELSE st = "revoked"
      purge == ~restart /\ revokedNow /\ PromoteAppliesTombstone
      fromDisk(r) == promDisk[r] /\ (~promDiskDef[r] \/ Prot(r))
      ownKeep(r) == held[f][r] /\ (dirty[f][r] \/ Pinned(f, r))
      adopted(r) == fromDisk(r) \/ ownKeep(r)
      keepDef(r) == adopted(r) /\ ((Prot(r) /\ promDiskDef[r]) \/ (ownKeep(r) /\ ~fromDisk(r)))
      keepWrite(r) == ~purge /\ st # "revoked" /\ held[f][r] /\ dirty[f][r] /\ ~fromDisk(r)
  IN
  /\ OldAcct
  /\ promoteOpen
  /\ promoteOpen' = FALSE
  /\ IF restart THEN
       UNCHANGED <<server, budget, st, stores, detail, twoPhase,
                   promDisk, promDiskDef, promCur, promGen, readGen, dropped >>
     ELSE
       /\ commitOpen' = FALSE
       /\ host' = f
       /\ held' = IF purge THEN [held EXCEPT ![f] = NoRows]
                  ELSE IF st = "revoked" THEN held
                  ELSE [held EXCEPT ![f] = [r \in Rows |-> adopted(r)]]
       /\ dirty' = IF purge THEN [dirty EXCEPT ![f] = NoRows] ELSE dirty
       /\ deferred' = IF purge THEN [deferred EXCEPT ![f] = NoRows]
                      ELSE IF st = "revoked" THEN deferred
                      ELSE [deferred EXCEPT ![f] = [r \in Rows |-> keepDef(r)]]
       /\ wcur' = IF purge THEN [wcur EXCEPT ![f] = -1]
                  ELSE IF st = "revoked" THEN wcur
                  ELSE [wcur EXCEPT ![f] = promCur]
       /\ disk' = [r \in Rows |-> IF purge THEN FALSE
                                  ELSE disk[r] \/ keepWrite(r)]
       /\ diskDef' = [r \in Rows |-> IF purge THEN FALSE
                                     ELSE diskDef[r] \/ keepWrite(r)]
       /\ repOps' = IF purge THEN [r \in Rows |-> "rv"]
                    ELSE IF st = "revoked"
                         THEN [r \in Rows |-> IF held[f][r] /\ ~deferred[f][r] THEN "up" ELSE "rm"]
                    ELSE [r \in Rows |-> IF adopted(r) /\ ~keepDef(r) THEN "up" ELSE "rm"]
       /\ repCur' = IF purge THEN -1
                    ELSE IF st = "revoked" THEN wcur[f]
                    ELSE promCur
       /\ IF purge THEN PurgeDetailOn(f)
          ELSE IF st = "revoked" THEN UNCHANGED detail
          ELSE DetailStep(f, adopted("r1"))
       /\ knows' = [knows EXCEPT ![f] = [r \in Rows |-> Prot(r)]]
       /\ UNCHANGED <<server, budget, st, diskCur, readProt, readAcct, acct, diskTomb, rotated,
                     sibMarked, diskMarks, gen,
                     promDisk, promDiskDef, promCur, promGen, readGen, dropped >>

(* The host window reloads its rows from disk; its unsent writes stay in the
   outbox (sent to the server) and keep their pending locks. A published
   generation is always prepared, so the reload reads it at once; the
   prepared file holds the protected rows (unsent writes and failed stubs
   among them). When its outbox protection is ready
   (seeded from the shared outbox), a deferred removal that no unsent write
   protects applies. The boot sweep of removedRows deletes stale entries by
   key: a whole-slice replace writes only the booting window's keys and
   wipes the sibling tab's live entry (TargetedBootDelete reads the disk
   key set). A boot reads the persisted tombstone - never the live
   machine state - and a standing tombstone purges the reloaded window
   and its disk. The follower resyncs; in a revoked scope the tombstone
   sends the purge again. *)
Reload ==
  LET tombNow == diskTomb
      newHeld == IF tombNow THEN NoRows
                 ELSE [r \in Rows |-> disk[r] /\ (~diskDef[r] \/ Prot(r))]
      keepDef(r) == newHeld[r] /\ Prot(r) /\ (diskDef[r] \/ ~disk[r])
      sweep == IF TargetedBootDelete THEN diskMarks ELSE NoRows
  IN
  /\ OldAcct
  /\ Spend
  /\ held' = [held EXCEPT ![host] = newHeld]
  /\ deferred' = [deferred EXCEPT ![host] = [r \in Rows |-> keepDef(r)]]
  /\ dirty' = IF tombNow THEN [dirty EXCEPT ![host] = NoRows] ELSE dirty
  /\ wcur' = [wcur EXCEPT ![host] = diskCur]
  /\ IF tombNow THEN /\ disk' = NoRows /\ diskDef' = NoRows
     ELSE /\ disk' = newHeld /\ diskDef' = [r \in Rows |-> keepDef(r)]
  /\ diskMarks' = sweep
  /\ repOps' = [r \in Rows |->
                  IF tombNow \/ st = "revoked" THEN "rv"
                  ELSE IF newHeld[r] /\ ~keepDef(r) THEN "up" ELSE "rm"]
  /\ repCur' = diskCur
  /\ IF host = "w1" THEN /\ openR1' = FALSE /\ detR1' = FALSE /\ markR1' = "none"
                        /\ UNCHANGED probe
     ELSE UNCHANGED detail
  /\ knows' = [knows EXCEPT ![host] = [r \in Rows |-> Prot(r)]]
  /\ commitOpen' = FALSE
  /\ promoteOpen' = FALSE
  /\ UNCHANGED <<server, st, host, dirty, diskCur, readProt, readAcct, acct, rotated,
                 gen, diskTomb, sibMarked, promDisk, promDiskDef, promCur, promGen, readGen, dropped >>

(* A follower window reloads: its rows come from the shared disk (its
   unsent writes stay in the outbox and keep their pending locks, but their
   row data comes from disk), then it asks the host for a snapshot. The
   boot sweep and the disk-key set behave as the host reload's. *)
FollowerReload ==
  LET f == Other(host)
      tombNow == diskTomb
      newHeld == IF tombNow THEN NoRows
                 ELSE [r \in Rows |-> disk[r] /\ (~diskDef[r] \/ Prot(r))]
      keepDef(r) == newHeld[r] /\ Prot(r) /\ (diskDef[r] \/ ~disk[r])
      sweep == IF TargetedBootDelete THEN diskMarks ELSE NoRows
  IN
  /\ OldAcct
  /\ st # "revoked"
  /\ Spend
  /\ held' = [held EXCEPT ![f] = newHeld]
  /\ deferred' = [deferred EXCEPT ![f] = [r \in Rows |-> keepDef(r)]]
  /\ dirty' = IF tombNow THEN [dirty EXCEPT ![f] = NoRows] ELSE dirty
  /\ knows' = [knows EXCEPT ![f] = [r \in Rows |-> Prot(r)]]
  /\ wcur' = [wcur EXCEPT ![f] = diskCur]
  /\ diskMarks' = sweep
  /\ repOps' = [r \in Rows |-> IF held[host][r] /\ ~deferred[host][r] THEN "up" ELSE "rm"]
  /\ repCur' = wcur[host]
  /\ IF f = "w1" THEN /\ openR1' = FALSE /\ detR1' = FALSE /\ markR1' = "none"
                     /\ UNCHANGED probe
     ELSE UNCHANGED detail
  /\ commitOpen' = FALSE
  /\ promoteOpen' = FALSE
  /\ UNCHANGED <<server, st, host, dirty, disk, diskDef, diskCur, readProt, readAcct,
                 acct, rotated, gen, diskTomb, sibMarked,
                 promDisk, promDiskDef, promCur, promGen, readGen, dropped >>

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
  /\ gen' = gen + 1
  /\ diskTomb' = FALSE
  /\ repOps' = NoOps
  /\ repCur' = -1
  /\ sibMarked' = NoRows
  /\ diskMarks' = NoRows
  /\ dropped' = NoRows
  /\ openR1' = FALSE
  /\ detR1' = FALSE
  /\ markR1' = "none"
  /\ promoteOpen' = FALSE
  /\ UNCHANGED <<server, host, probe, commitOpen, readProt, readAcct,
                 promDisk, promDiskDef, promCur, promGen, readGen >>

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
  \/ ClearDenial
  \/ Authorize
  \/ FollowerApply
  \/ \E w \in Windows, r \in Rows : LocalWrite(w, r) \/ Ack(w, r) \/ EnqueueSeen(w, r)
  \/ Open
  \/ Close
  \/ \E r \in Rows : SibMark(r)
  \/ SwitchAcct
  \/ ProbeServe
  \/ UnauthProbe
  \/ ProbeReply
  \/ PromoteBegin
  \/ PromoteEnd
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

(* An unsent write is never lost: its row is held, or still backed by the
   file (a reload re-adopts it), or a revocation purged it or a rotation
   by a window that does not hold it removed its backing (dropped) - the
   durable outbox entry stays either way and the write still delivers. *)
NoLostLocalWrites ==
  ~diskTomb => \A w \in Windows, r \in Rows :
                 dirty[w][r] => held[w][r] \/ disk[r] \/ dropped[r]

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
    /\ \A r \in Rows : ~sibMarked[r]
    /\ diskCur = -1

(* A boot never wipes a live entry that another tab holds on the one disk
   table: the whole-slice replace writes only the booting window's keys,
   and targeted key deletes leave the rest of the key set standing. *)
NoSiblingWipe == \A r \in Rows : sibMarked[r] => diskMarks[r]

(* A caught-up host's held rows are backed by the file: the cursor it
   serves is the cursor of a file that holds them. *)
HeldBacked == Quiet => \A r \in Rows : held[host][r] => disk[r]
====

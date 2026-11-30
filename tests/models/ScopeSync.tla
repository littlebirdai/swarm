---- MODULE ScopeSync ----
(* Interest-scope sync protocol model.
   Models two scopes across two chunks:
     - "u" (user scope) in chunk 0
     - "p" (project scope) in chunk 1
   Checks all eight guard properties:
     1. BackfillBeforeStamp: a new or re-entered scope never stamps cursor at head without applying rows.
     2. RefillOnFloorAboveCursor: when floor > cursor, client runs paged ScopeSnapshot instead of stamping cursor.
     3. PruneOnRefillComplete: completing ScopeSnapshot prunes held clean rows deleted/moved below the floor.
     4. NoStampOnFailedRefill: a failed warm or cold refill never stamps syncLogScopeStamps.
     5. AuthGateSweep: an unauthenticated getHeads on chunk 1 never revokes scope "p".
     6. ProtectDirtyOnEvict: immediate local cache eviction never drops a dirty (pending/outbox) row and clears cursor so re-entry backfills.
     7. PurgeDetailsAndTombstone: revocation purges parent and detail rows (even pinned) and blocks late commits.
     8. RetireBeforeUnprotect: receipt outbox protection is cleared only when the durable outbox row retires.
*)
EXTENDS Integers

CONSTANTS BackfillBeforeStamp,
          RefillOnFloorAboveCursor,
          PruneOnRefillComplete,
          NoStampOnFailedRefill,
          AuthGateSweep,
          ProtectDirtyOnEvict,
          PurgeDetailsAndTombstone,
          RetireBeforeUnprotect

Scopes == {"u", "p"}
MaxPos == 2

VARIABLES
  \* Server state
  serverHead,      \* [Scopes -> 0..MaxPos]
  serverFloor,     \* [Scopes -> 0..MaxPos]
  serverAccess,    \* [Scopes -> BOOLEAN]

  \* Client per-scope state machine
  state,           \* [Scopes -> {"not_subscribed","subscribing","backfilling","refilling","live","evicted","revoked","resubscribing"}]
  cursor,          \* [Scopes -> -1..MaxPos] (-1 means none)
  applied,         \* [Scopes -> 0..MaxPos] (rows applied in store)
  hasRows,         \* [Scopes -> BOOLEAN]
  hasDetails,      \* [Scopes -> BOOLEAN]
  detailPinned,    \* [Scopes -> BOOLEAN]
  dirtyRow,        \* [Scopes -> BOOLEAN] (unacknowledged local pending/outbox write)
  tombstone,       \* [Scopes -> BOOLEAN]
  chunkAuth,       \* [Scopes -> {"unknown","unauthenticated","authenticated"}]
  wantScope,       \* [Scopes -> BOOLEAN]

  \* ScopeSnapshot paging and prune state for "p"
  refillPage,      \* 0..1 (0 = page 0 / idle, 1 = page 0 applied, waiting for final page)
  refillSnapPos,   \* -1..MaxPos (snapshotPosition captured on page 0)
  staleRow,        \* BOOLEAN (clean held row in "p" deleted/moved on server below floor)
  scopeStamped,    \* BOOLEAN (syncLogScopeStamps["p"])

  \* Receipt outbox protection state
  outboxDurable,   \* BOOLEAN
  outboxProtected, \* BOOLEAN

  \* Fault latches for invariants
  falseRevoked,          \* BOOLEAN
  lostDirtyWrite,        \* BOOLEAN
  stampedOnFailedRefill  \* BOOLEAN

vars == <<serverHead, serverFloor, serverAccess,
          state, cursor, applied, hasRows, hasDetails, detailPinned, dirtyRow, tombstone,
          chunkAuth, wantScope,
          refillPage, refillSnapPos, staleRow, scopeStamped,
          outboxDurable, outboxProtected,
          falseRevoked, lostDirtyWrite, stampedOnFailedRefill>>

Init ==
  /\ serverHead = [s \in Scopes |-> 1]
  /\ serverFloor = [s \in Scopes |-> 0]
  /\ serverAccess = [s \in Scopes |-> TRUE]
  /\ state = [s \in Scopes |-> IF s = "u" THEN "live" ELSE "not_subscribed"]
  /\ cursor = [s \in Scopes |-> IF s = "u" THEN 1 ELSE -1]
  /\ applied = [s \in Scopes |-> IF s = "u" THEN 1 ELSE 0]
  /\ hasRows = [s \in Scopes |-> IF s = "u" THEN TRUE ELSE FALSE]
  /\ hasDetails = [s \in Scopes |-> FALSE]
  /\ detailPinned = [s \in Scopes |-> FALSE]
  /\ dirtyRow = [s \in Scopes |-> FALSE]
  /\ tombstone = [s \in Scopes |-> FALSE]
  /\ chunkAuth = [s \in Scopes |-> IF s = "u" THEN "authenticated" ELSE "unknown"]
  /\ wantScope = [s \in Scopes |-> IF s = "u" THEN TRUE ELSE FALSE]
  /\ refillPage = 0
  /\ refillSnapPos = -1
  /\ staleRow = FALSE
  /\ scopeStamped = FALSE
  /\ outboxDurable = TRUE
  /\ outboxProtected = TRUE
  /\ falseRevoked = FALSE
  /\ lostDirtyWrite = FALSE
  /\ stampedOnFailedRefill = FALSE

\* Server advances head for a scope (can interleave concurrently during ScopeSnapshot paging)
ServerWrite(s) ==
  /\ serverHead[s] < MaxPos
  /\ serverHead' = [serverHead EXCEPT ![s] = @ + 1]
  /\ UNCHANGED <<serverFloor, serverAccess, state, cursor, applied, hasRows, hasDetails, detailPinned, dirtyRow, tombstone, chunkAuth, wantScope, refillPage, refillSnapPos, staleRow, scopeStamped, outboxDurable, outboxProtected, falseRevoked, lostDirtyWrite, stampedOnFailedRefill>>

\* Server retention trims the log floor above 0 (up to serverHead) and may delete a row below the floor
ServerTrimFloor(s) ==
  /\ serverFloor[s] < serverHead[s]
  /\ serverFloor' = [serverFloor EXCEPT ![s] = serverHead[s]]
  /\ IF s = "p" /\ hasRows["p"] /\ ~dirtyRow["p"] /\ serverHead["p"] > cursor["p"] THEN
       staleRow' = TRUE
     ELSE
       UNCHANGED staleRow
  /\ UNCHANGED <<serverHead, serverAccess, state, cursor, applied, hasRows, hasDetails, detailPinned, dirtyRow, tombstone, chunkAuth, wantScope, refillPage, refillSnapPos, scopeStamped, outboxDurable, outboxProtected, falseRevoked, lostDirtyWrite, stampedOnFailedRefill>>

\* Server revokes access to project scope "p"
ServerRevokeP ==
  /\ serverAccess["p"] = TRUE
  /\ serverAccess' = [serverAccess EXCEPT !["p"] = FALSE]
  /\ UNCHANGED <<serverHead, serverFloor, state, cursor, applied, hasRows, hasDetails, detailPinned, dirtyRow, tombstone, chunkAuth, wantScope, refillPage, refillSnapPos, staleRow, scopeStamped, outboxDurable, outboxProtected, falseRevoked, lostDirtyWrite, stampedOnFailedRefill>>

\* Client subscribes to "p" (initial or after eviction)
SubscribeP ==
  /\ state["p"] \in {"not_subscribed", "evicted"}
  /\ wantScope' = [wantScope EXCEPT !["p"] = TRUE]
  /\ state' = [state EXCEPT !["p"] = IF state["p"] = "evicted" THEN "resubscribing" ELSE "subscribing"]
  /\ UNCHANGED <<serverHead, serverFloor, serverAccess, cursor, applied, hasRows, hasDetails, detailPinned, dirtyRow, tombstone, chunkAuth, refillPage, refillSnapPos, staleRow, scopeStamped, outboxDurable, outboxProtected, falseRevoked, lostDirtyWrite, stampedOnFailedRefill>>

\* Authenticated getHeads for "p" when authorized
HeadsAuthP ==
  /\ state["p"] \in {"subscribing", "resubscribing", "live"}
  /\ serverAccess["p"] = TRUE
  /\ chunkAuth' = [chunkAuth EXCEPT !["p"] = "authenticated"]
  /\ IF cursor["p"] = -1 /\ serverHead["p"] > 0 THEN
       IF BackfillBeforeStamp THEN
         /\ state' = [state EXCEPT !["p"] = "backfilling"]
         /\ UNCHANGED cursor
       ELSE
         \* Bug: stamps cursor at head without fetching rows
         /\ state' = [state EXCEPT !["p"] = "live"]
         /\ cursor' = [cursor EXCEPT !["p"] = serverHead["p"]]
     ELSE IF cursor["p"] < serverHead["p"] \/ serverFloor["p"] > cursor["p"] THEN
       /\ state' = [state EXCEPT !["p"] = "backfilling"]
       /\ UNCHANGED cursor
     ELSE
       /\ state' = [state EXCEPT !["p"] = "live"]
       /\ UNCHANGED cursor
  /\ UNCHANGED <<serverHead, serverFloor, serverAccess, applied, hasRows, hasDetails, detailPinned, dirtyRow, tombstone, wantScope, refillPage, refillSnapPos, staleRow, scopeStamped, outboxDurable, outboxProtected, falseRevoked, lostDirtyWrite, stampedOnFailedRefill>>

\* Range backfill applies rows when floor <= from
BackfillApplyP ==
  /\ state["p"] = "backfilling"
  /\ serverAccess["p"] = TRUE
  /\ LET from == IF cursor["p"] = -1 THEN 0 ELSE cursor["p"] IN
     /\ serverFloor["p"] <= from
     /\ applied' = [applied EXCEPT !["p"] = serverHead["p"]]
     /\ cursor' = [cursor EXCEPT !["p"] = serverHead["p"]]
     /\ hasRows' = [hasRows EXCEPT !["p"] = TRUE]
     /\ hasDetails' = [hasDetails EXCEPT !["p"] = TRUE]
     /\ state' = [state EXCEPT !["p"] = "live"]
     /\ scopeStamped' = TRUE
  /\ UNCHANGED <<serverHead, serverFloor, serverAccess, detailPinned, dirtyRow, tombstone, chunkAuth, wantScope, refillPage, refillSnapPos, staleRow, outboxDurable, outboxProtected, falseRevoked, lostDirtyWrite, stampedOnFailedRefill>>

\* Floor above cursor triggers paged ScopeSnapshot (captures snapshotPosition on page 0)
StartRefillP ==
  /\ state["p"] = "backfilling"
  /\ serverAccess["p"] = TRUE
  /\ LET from == IF cursor["p"] = -1 THEN 0 ELSE cursor["p"] IN
     /\ serverFloor["p"] > from
     /\ IF ~RefillOnFloorAboveCursor THEN
          \* Bug: stamps cursor at head without refilling rows
          /\ cursor' = [cursor EXCEPT !["p"] = serverHead["p"]]
          /\ state' = [state EXCEPT !["p"] = "live"]
          /\ UNCHANGED <<refillPage, refillSnapPos>>
        ELSE
          /\ state' = [state EXCEPT !["p"] = "refilling"]
          /\ refillPage' = 0
          /\ refillSnapPos' = serverHead["p"]
          /\ UNCHANGED cursor
  /\ UNCHANGED <<serverHead, serverFloor, serverAccess, applied, hasRows, hasDetails, detailPinned, dirtyRow, tombstone, chunkAuth, wantScope, staleRow, scopeStamped, outboxDurable, outboxProtected, falseRevoked, lostDirtyWrite, stampedOnFailedRefill>>

\* ScopeSnapshot page 0 applied (does not prune or stamp cursor yet; concurrent ServerWrite may interleave)
RefillPage0P ==
  /\ state["p"] = "refilling"
  /\ refillPage = 0
  /\ serverAccess["p"] = TRUE
  /\ refillPage' = 1
  /\ UNCHANGED <<serverHead, serverFloor, serverAccess, state, cursor, applied, hasRows, hasDetails, detailPinned, dirtyRow, tombstone, chunkAuth, wantScope, refillSnapPos, staleRow, scopeStamped, outboxDurable, outboxProtected, falseRevoked, lostDirtyWrite, stampedOnFailedRefill>>

\* ScopeSnapshot final page applied: prunes absent clean rows, stamps cursor = refillSnapPos, and backfills if concurrent writes moved serverHead past refillSnapPos
RefillCompleteP ==
  /\ state["p"] = "refilling"
  /\ refillPage = 1
  /\ serverAccess["p"] = TRUE
  /\ applied' = [applied EXCEPT !["p"] = refillSnapPos]
  /\ cursor' = [cursor EXCEPT !["p"] = refillSnapPos]
  /\ hasRows' = [hasRows EXCEPT !["p"] = TRUE]
  /\ hasDetails' = [hasDetails EXCEPT !["p"] = TRUE]
  /\ staleRow' = IF PruneOnRefillComplete THEN FALSE ELSE staleRow
  /\ refillPage' = 0
  /\ refillSnapPos' = -1
  /\ IF serverHead["p"] > refillSnapPos THEN
       \* Concurrent write occurred during paging: immediately backfill from refillSnapPos
       /\ state' = [state EXCEPT !["p"] = "backfilling"]
       /\ UNCHANGED scopeStamped
     ELSE
       /\ state' = [state EXCEPT !["p"] = "live"]
       /\ scopeStamped' = TRUE
  /\ UNCHANGED <<serverHead, serverFloor, serverAccess, detailPinned, dirtyRow, tombstone, chunkAuth, wantScope, outboxDurable, outboxProtected, falseRevoked, lostDirtyWrite, stampedOnFailedRefill>>

\* ScopeSnapshot fails transiently (unauthenticated / unavailable / network): must NOT stamp cursor or syncLogScopeStamps
RefillFailedP ==
  /\ state["p"] = "refilling"
  /\ state' = [state EXCEPT !["p"] = "backfilling"]
  /\ refillPage' = 0
  /\ refillSnapPos' = -1
  /\ IF NoStampOnFailedRefill THEN
       UNCHANGED <<scopeStamped, stampedOnFailedRefill>>
     ELSE
       \* Bug: failed warm/cold refill stamps syncLogScopeStamps
       /\ scopeStamped' = TRUE
       /\ stampedOnFailedRefill' = TRUE
  /\ UNCHANGED <<serverHead, serverFloor, serverAccess, cursor, applied, hasRows, hasDetails, detailPinned, dirtyRow, tombstone, chunkAuth, wantScope, staleRow, outboxDurable, outboxProtected, falseRevoked, lostDirtyWrite>>

\* UI pins a detail row while live
PinDetailP ==
  /\ state["p"] = "live"
  /\ hasDetails["p"] = TRUE
  /\ detailPinned["p"] = FALSE
  /\ detailPinned' = [detailPinned EXCEPT !["p"] = TRUE]
  /\ UNCHANGED <<serverHead, serverFloor, serverAccess, state, cursor, applied, hasRows, hasDetails, dirtyRow, tombstone, chunkAuth, wantScope, refillPage, refillSnapPos, staleRow, scopeStamped, outboxDurable, outboxProtected, falseRevoked, lostDirtyWrite, stampedOnFailedRefill>>

\* Local optimistic write marks row dirty while live
LocalWriteP ==
  /\ state["p"] = "live"
  /\ hasRows["p"] = TRUE
  /\ dirtyRow["p"] = FALSE
  /\ dirtyRow' = [dirtyRow EXCEPT !["p"] = TRUE]
  /\ UNCHANGED <<serverHead, serverFloor, serverAccess, state, cursor, applied, hasRows, hasDetails, detailPinned, tombstone, chunkAuth, wantScope, refillPage, refillSnapPos, staleRow, scopeStamped, outboxDurable, outboxProtected, falseRevoked, lostDirtyWrite, stampedOnFailedRefill>>

\* Local optimistic write finishes syncing
LocalWriteAckP ==
  /\ dirtyRow["p"] = TRUE
  /\ dirtyRow' = [dirtyRow EXCEPT !["p"] = FALSE]
  /\ UNCHANGED <<serverHead, serverFloor, serverAccess, state, cursor, applied, hasRows, hasDetails, detailPinned, tombstone, chunkAuth, wantScope, refillPage, refillSnapPos, staleRow, scopeStamped, outboxDurable, outboxProtected, falseRevoked, lostDirtyWrite, stampedOnFailedRefill>>

\* Transient unauthenticated getHeads on chunk 1 (no user: scope in chunk 1)
UnauthHeadsChunk1 ==
  /\ state["p"] \in {"subscribing", "backfilling", "refilling", "live", "resubscribing"}
  /\ serverAccess["p"] = TRUE
  /\ chunkAuth' = [chunkAuth EXCEPT !["p"] = "unauthenticated"]
  /\ IF AuthGateSweep THEN
       UNCHANGED <<state, cursor, applied, hasRows, hasDetails, tombstone, refillPage, refillSnapPos, falseRevoked>>
     ELSE
       \* Bug: unauthenticated empty heads on chunk 1 revokes "p"
       /\ state' = [state EXCEPT !["p"] = "revoked"]
       /\ cursor' = [cursor EXCEPT !["p"] = -1]
       /\ applied' = [applied EXCEPT !["p"] = 0]
       /\ hasRows' = [hasRows EXCEPT !["p"] = FALSE]
       /\ hasDetails' = [hasDetails EXCEPT !["p"] = FALSE]
       /\ tombstone' = [tombstone EXCEPT !["p"] = TRUE]
       /\ refillPage' = 0
       /\ refillSnapPos' = -1
       /\ falseRevoked' = TRUE
  /\ UNCHANGED <<serverHead, serverFloor, serverAccess, detailPinned, dirtyRow, wantScope, staleRow, scopeStamped, outboxDurable, outboxProtected, lostDirtyWrite, stampedOnFailedRefill>>

\* Authenticated sweep, getRange refusal, or scopeSnapshot refusal revokes "p" when serverAccess["p"] = FALSE
RevokeP ==
  /\ state["p"] \in {"subscribing", "backfilling", "refilling", "live", "resubscribing"}
  /\ serverAccess["p"] = FALSE
  /\ chunkAuth' = [chunkAuth EXCEPT !["p"] = "authenticated"]
  /\ state' = [state EXCEPT !["p"] = "revoked"]
  /\ cursor' = [cursor EXCEPT !["p"] = -1]
  /\ applied' = [applied EXCEPT !["p"] = 0]
  /\ hasRows' = [hasRows EXCEPT !["p"] = FALSE]
  /\ dirtyRow' = [dirtyRow EXCEPT !["p"] = FALSE]
  /\ staleRow' = FALSE
  /\ refillPage' = 0
  /\ refillSnapPos' = -1
  /\ scopeStamped' = FALSE
  /\ IF PurgeDetailsAndTombstone THEN
       /\ hasDetails' = [hasDetails EXCEPT !["p"] = FALSE]
       /\ detailPinned' = [detailPinned EXCEPT !["p"] = FALSE]
       /\ tombstone' = [tombstone EXCEPT !["p"] = TRUE]
     ELSE
       \* Bug: pinned detail survives revocation and no tombstone
       /\ hasDetails' = [hasDetails EXCEPT !["p"] = detailPinned["p"]]
       /\ UNCHANGED <<detailPinned, tombstone>>
  /\ UNCHANGED <<serverHead, serverFloor, serverAccess, wantScope, outboxDurable, outboxProtected, falseRevoked, lostDirtyWrite, stampedOnFailedRefill>>

\* Late commit/rollback arrives for a revoked scope
LateCommitP ==
  /\ state["p"] = "revoked"
  /\ IF tombstone["p"] THEN
       UNCHANGED <<hasRows, hasDetails>>
     ELSE
       \* Without tombstone, late write resurrects rows
       /\ hasRows' = [hasRows EXCEPT !["p"] = TRUE]
       /\ UNCHANGED hasDetails
  /\ UNCHANGED <<serverHead, serverFloor, serverAccess, state, cursor, applied, detailPinned, dirtyRow, tombstone, chunkAuth, wantScope, refillPage, refillSnapPos, staleRow, scopeStamped, outboxDurable, outboxProtected, falseRevoked, lostDirtyWrite, stampedOnFailedRefill>>

\* Immediate local cache eviction when scope leaves active set
EvictLocalP ==
  /\ state["p"] \in {"live", "backfilling", "refilling"}
  /\ wantScope["p"] = TRUE
  /\ wantScope' = [wantScope EXCEPT !["p"] = FALSE]
  /\ state' = [state EXCEPT !["p"] = "evicted"]
  /\ cursor' = [cursor EXCEPT !["p"] = -1]
  /\ applied' = [applied EXCEPT !["p"] = 0]
  /\ staleRow' = FALSE
  /\ refillPage' = 0
  /\ refillSnapPos' = -1
  /\ scopeStamped' = FALSE
  /\ IF ProtectDirtyOnEvict THEN
       /\ hasRows' = [hasRows EXCEPT !["p"] = dirtyRow["p"]]
       /\ hasDetails' = [hasDetails EXCEPT !["p"] = dirtyRow["p"]]
       /\ detailPinned' = [detailPinned EXCEPT !["p"] = FALSE]
       /\ UNCHANGED lostDirtyWrite
     ELSE
       \* Bug: eviction drops unacknowledged dirty local rows
       /\ hasRows' = [hasRows EXCEPT !["p"] = FALSE]
       /\ hasDetails' = [hasDetails EXCEPT !["p"] = FALSE]
       /\ detailPinned' = [detailPinned EXCEPT !["p"] = FALSE]
       /\ lostDirtyWrite' = (lostDirtyWrite \/ dirtyRow["p"])
  /\ UNCHANGED <<serverHead, serverFloor, serverAccess, dirtyRow, tombstone, chunkAuth, outboxDurable, outboxProtected, falseRevoked, stampedOnFailedRefill>>

\* Receipt outbox settlement while durable row is still kept for replay
ReceiptSettledKept ==
  /\ outboxDurable = TRUE
  /\ outboxProtected = TRUE
  /\ IF RetireBeforeUnprotect THEN
       UNCHANGED outboxProtected
     ELSE
       \* Bug: clears protection before outbox row is retired
       outboxProtected' = FALSE
  /\ UNCHANGED <<serverHead, serverFloor, serverAccess, state, cursor, applied, hasRows, hasDetails, detailPinned, dirtyRow, tombstone, chunkAuth, wantScope, refillPage, refillSnapPos, staleRow, scopeStamped, outboxDurable, falseRevoked, lostDirtyWrite, stampedOnFailedRefill>>

\* Receipt outbox row retired
ReceiptOutboxRetired ==
  /\ outboxDurable = TRUE
  /\ outboxDurable' = FALSE
  /\ outboxProtected' = FALSE
  /\ UNCHANGED <<serverHead, serverFloor, serverAccess, state, cursor, applied, hasRows, hasDetails, detailPinned, dirtyRow, tombstone, chunkAuth, wantScope, refillPage, refillSnapPos, staleRow, scopeStamped, falseRevoked, lostDirtyWrite, stampedOnFailedRefill>>

Next ==
  \/ \E s \in Scopes : ServerWrite(s)
  \/ \E s \in Scopes : ServerTrimFloor(s)
  \/ ServerRevokeP
  \/ SubscribeP
  \/ HeadsAuthP
  \/ BackfillApplyP
  \/ StartRefillP
  \/ RefillPage0P
  \/ RefillCompleteP
  \/ RefillFailedP
  \/ PinDetailP
  \/ LocalWriteP
  \/ LocalWriteAckP
  \/ UnauthHeadsChunk1
  \/ RevokeP
  \/ LateCommitP
  \/ EvictLocalP
  \/ ReceiptSettledKept
  \/ ReceiptOutboxRetired

Spec == Init /\ [][Next]_vars

\* Invariants
NoSkippedGap == \A s \in Scopes : cursor[s] <= applied[s]
NoStaleRowsAfterRefill == (state["p"] = "live" /\ cursor["p"] >= serverFloor["p"]) => ~staleRow
NoStampOnFailedRefillInv == ~stampedOnFailedRefill
NoFalseRevocation == ~falseRevoked
NoLostLocalWrites == ~lostDirtyWrite
RevokedRowsStayGone == \A s \in Scopes : state[s] = "revoked" => (~hasRows[s] /\ ~hasDetails[s])
OutboxProtectedWhileDurable == outboxDurable => outboxProtected
====

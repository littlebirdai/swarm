---- MODULE ScopeOverlap ----
(* Interest-scope sync, part 3: one row in scopes that the client may follow,
   such as a task in user:U and project:P, or a task that moves from
   project:A to project:B or to a project the client does not follow. The
   client holds the row once; its local fields claim the scopes it was in
   when the client last read it.

   Server: the row is in any subset of S1, S2 and S3, or in none (deleted).
   S1 and S2 can be followed; S3 never is. Each write that changes the row's
   membership in S1 or S2 moves that scope's one coalesced action to the
   next position, with the fields of the write. Retention can drop a scope's
   actions; the client then settles that scope (exact, as ScopeSync proves).

   Client: per followed scope, a cursor. A log read is a range request; the
   server answers it with the scope's action as of the answer, and the reply
   commits later, so it can carry an older action than the client already
   applied from another scope. While one range is in flight, a log read of
   the other scope is one step. A log upsert applies the fields it carries.
   Every applied log action for the row id (a delete of a row the client
   does not hold included) and every commit of server data records the
   log-apply sequence number for the row id. Eviction and revocation are
   local drops and record nothing. A range upsert of a row that another
   scope wrote since the request was sent goes through byIds (RangeFence):
   applied as is, a slow range read puts an older scope claim back and the
   next eviction loses the row. A log delete, and a settle prune of a row that another followed
   scope claims, send one byIds request; the server answers later, and other
   scopes' log applies can run before the answer arrives. The answer upserts
   the row when its fields put it in a followed scope and removes it
   otherwise. An answer for a row that another commit wrote after the
   request was sent is read again: the other write may carry older server
   data than the answer, so neither may simply win. A byIds answer that
   comes back unauthenticated waits (ByIdsAuth): it removes and writes
   nothing, and the request goes out again when the auth returns. Leaving a
   scope (eviction or revocation) removes the row unless the other followed
   scope claims it.

   Each guard CONSTANT, set to FALSE, must give the counterexample named in
   expectations.json. *)
EXTENDS Integers

CONSTANTS ByIdsOnDelete, \* a log delete goes through byIds, never removes directly
          ByIdsOnPrune,  \* a prune of a row another scope claims goes through byIds
          FreshByIds,    \* an answer never overrides a write made after its request
          RereadOnConflict, \* such an answer is read again, never skipped
          RangeFence,    \* a range upsert of a row another scope wrote since the send goes through byIds
          ByIdsAuth,     \* an unauthenticated byIds answer waits; it removes nothing
          RecordUnheldDelete, \* a delete of a row the client does not hold still records the sequence
          Budget         \* number of server writes, retention runs, scope changes and token refreshes

All == {"S1", "S2", "S3"}
Logged == {"S1", "S2"}
Other(s) == IF s = "S1" THEN "S2" ELSE "S1"

VARIABLES inS, budget, head, floor, op, fields,
          followed, held, claim, cursor, seq, rowSeq, req, rng, authWait

vars == <<inS, budget, head, floor, op, fields,
          followed, held, claim, cursor, seq, rowSeq, req, rng, authWait>>

NoF == [x \in All |-> FALSE]
None == [st |-> "none", kind |-> "byids", s |-> "S1", start |-> 0, to |-> 0,
         ex |-> FALSE, f |-> NoF, unauth |-> FALSE]
NoRange == [st |-> "none", s |-> "S1", start |-> 0, act |-> "none", to |-> 0,
            f |-> NoF]

InFollowed(f) == \E s \in Logged : followed[s] /\ f[s]

Init ==
  /\ inS = [s \in All |-> s = "S1"]
  /\ budget = Budget
  /\ head = [s \in Logged |-> IF s = "S1" THEN 1 ELSE 0]
  /\ floor = [s \in Logged |-> 0]
  /\ op = [s \in Logged |-> IF s = "S1" THEN "up" ELSE "none"]
  /\ fields = [s \in Logged |-> [x \in All |-> x = "S1"]]
  /\ followed = [s \in Logged |-> TRUE]
  /\ held = FALSE
  /\ claim = NoF
  /\ cursor = [s \in Logged |-> 0]
  /\ seq = 0
  /\ rowSeq = 0
  /\ req = None
  /\ rng = NoRange
  /\ authWait = FALSE

Spend == budget > 0 /\ budget' = budget - 1
Idle == req.st = "none"
(* One settle, byIds or range request is in flight at a time. A log read of
   the other scope while one is in flight is one step, so two scopes race. *)
SendFree == Idle /\ rng.st = "none"
ReadFree(s) == (Idle \/ req.s # s) /\ (rng.st = "none" \/ rng.s # s)

(* ---------------- Server ---------------- *)

Write(next) ==
  /\ next # inS
  /\ \E s \in All : inS[s]
  /\ Spend
  /\ inS' = next
  /\ LET touched(s) == inS[s] \/ next[s] IN
     /\ head' = [s \in Logged |-> IF touched(s) THEN head[s] + 1 ELSE head[s]]
     /\ op' = [s \in Logged |->
                 IF ~touched(s) THEN op[s] ELSE IF next[s] THEN "up" ELSE "del"]
     /\ fields' = [s \in Logged |-> IF touched(s) THEN next ELSE fields[s]]
  /\ UNCHANGED <<floor, followed, held, claim, cursor, seq, rowSeq, req, rng, authWait>>

Retention(s) ==
  /\ floor[s] < head[s]
  /\ Spend
  /\ floor' = [floor EXCEPT ![s] = head[s]]
  /\ op' = [op EXCEPT ![s] = "none"]
  /\ UNCHANGED <<inS, head, fields, followed, held, claim, cursor, seq, rowSeq, req, rng, authWait>>

(* ---------------- Requests ---------------- *)

Send(kind, s, to) ==
  req' = [st |-> "sent", kind |-> kind, s |-> s, start |-> seq, to |-> to,
          ex |-> FALSE, f |-> NoF, unauth |-> FALSE]

(* The server answers a request in flight: a settle read returns whether the
   row is in the settled scope and that scope's head; a range read returns
   the scope's action as of now; a byIds read returns the row wherever it
   is, or "unauthenticated" when the token expired. *)
ByIdsServe ==
  /\ req.st = "sent"
  /\ IF req.kind = "settle" THEN
       /\ req' = [req EXCEPT !.st = "answered",
                            !.ex = inS[req.s],
                            !.f = inS,
                            !.to = head[req.s]]
       /\ UNCHANGED budget
     ELSE
       \/ /\ req' = [req EXCEPT !.st = "answered",
                                 !.ex = \E x \in All : inS[x],
                                 !.f = inS]
          /\ UNCHANGED budget
       \/ /\ Spend
          /\ req' = [req EXCEPT !.st = "answered", !.unauth = TRUE]
  /\ UNCHANGED <<inS, head, floor, op, fields, followed, held, claim, cursor, seq, rowSeq, rng, authWait>>

RangeServe ==
  /\ rng.st = "sent"
  /\ rng' = [rng EXCEPT !.st = "answered",
                         !.act = IF floor[rng.s] > cursor[rng.s] THEN "resync" ELSE op[rng.s],
                         !.f = fields[rng.s],
                         !.to = head[rng.s]]
  /\ UNCHANGED <<inS, budget, head, floor, op, fields, followed, held, claim, cursor, seq, rowSeq, req, authWait>>

(* ---------------- Client ---------------- *)

Remove ==
  /\ held' = FALSE
  /\ seq' = seq + 1
  /\ rowSeq' = seq + 1
  /\ UNCHANGED claim

Upsert(f) ==
  /\ held' = TRUE
  /\ claim' = f
  /\ seq' = seq + 1
  /\ rowSeq' = seq + 1

(* A delete that reaches the client goes through byIds when the row is
   held; otherwise it only records the sequence (RecordUnheldDelete): the
   recording is what makes a later answer for the row stale. *)
OnDelete(s, to) ==
  IF held /\ ByIdsOnDelete THEN
    /\ Idle
    /\ Send("byids", s, to)
    /\ UNCHANGED <<held, claim, seq, rowSeq, cursor>>
  ELSE IF held THEN
    /\ Remove
    /\ cursor' = [cursor EXCEPT ![s] = to]
    /\ UNCHANGED req
  ELSE
    /\ seq' = seq + 1
    /\ rowSeq' = IF RecordUnheldDelete THEN seq + 1 ELSE rowSeq
    /\ cursor' = [cursor EXCEPT ![s] = to]
    /\ UNCHANGED <<held, claim, req>>

(* Read scope s's log above its cursor. With no range in flight, the read
   is a request (RangeServe, then RangeReply). While another scope's range
   is in flight, the read is one step. *)
Apply(s) ==
  /\ followed[s]
  /\ cursor[s] >= 0
  /\ cursor[s] < head[s]
  /\ floor[s] <= cursor[s]
  /\ IF rng.st = "none" THEN
       /\ SendFree
       /\ rng' = [st |-> "sent", s |-> s, start |-> seq, act |-> "none", to |-> 0, f |-> NoF]
       /\ UNCHANGED <<req, held, claim, cursor, seq, rowSeq, authWait>>
     ELSE
       /\ ReadFree(s)
       /\ CASE op[s] = "up" ->
              /\ Upsert(fields[s])
              /\ cursor' = [cursor EXCEPT ![s] = head[s]]
              /\ UNCHANGED req
           [] op[s] = "del" ->
              /\ OnDelete(s, head[s])
           [] OTHER ->
              /\ cursor' = [cursor EXCEPT ![s] = head[s]]
              /\ UNCHANGED <<held, claim, seq, rowSeq, req>>
       /\ UNCHANGED <<rng, authWait>>
  /\ UNCHANGED <<inS, budget, head, floor, op, fields, followed>>

(* The range reply commits with the scope's cursor. An upsert of a row that
   another scope applied or committed since the request was sent may carry
   older fields than that write, or newer: the client cannot tell, so under
   RangeFence the row goes through byIds and is never applied as is. A
   resync (retention passed the cursor) turns into the settle read. *)
StaleRange == rowSeq > rng.start

RangeReply ==
  /\ rng.st = "answered"
  /\ IF rng.act = "up" /\ StaleRange /\ RangeFence THEN
       /\ Idle
       /\ Send("byids", rng.s, rng.to)
       /\ rng' = NoRange
       /\ UNCHANGED <<held, claim, seq, rowSeq, cursor, authWait>>
     ELSE IF rng.act = "up" THEN
       /\ Upsert(rng.f)
       /\ rng' = NoRange
       /\ cursor' = [cursor EXCEPT ![rng.s] = rng.to]
       /\ UNCHANGED <<req, authWait>>
     ELSE IF rng.act = "del" THEN
       /\ OnDelete(rng.s, rng.to)
       /\ rng' = NoRange
       /\ UNCHANGED authWait
     ELSE IF rng.act = "resync" THEN
       /\ Idle
       /\ Send("settle", rng.s, 0)
       /\ rng' = NoRange
       /\ UNCHANGED <<held, claim, seq, rowSeq, cursor, authWait>>
     ELSE
       /\ rng' = NoRange
       /\ cursor' = [cursor EXCEPT ![rng.s] = rng.to]
       /\ UNCHANGED <<held, claim, seq, rowSeq, req, authWait>>
  /\ UNCHANGED <<inS, budget, head, floor, op, fields, followed>>

(* Settle scope s after retention passed its cursor: the settle read is a
   request, and other scopes can apply their logs, or leave, before its
   answer arrives. *)
Settle(s) ==
  /\ SendFree
  /\ followed[s]
  /\ cursor[s] = -1 \/ floor[s] > cursor[s]
  /\ Send("settle", s, 0)
  /\ UNCHANGED <<inS, budget, head, floor, op, fields, followed, held, claim, cursor, seq, rowSeq, rng, authWait>>

Stale == FreshByIds /\ rowSeq > req.start

(* An answer arrives and commits. An unauthenticated byIds answer waits under
   ByIdsAuth and is sent again when the auth returns; without the guard it
   reads as "the row is gone". A settle answer for a row that left the scope
   while another followed scope claims it turns into a byIds request. *)
ByIdsReply ==
  /\ req.st = "answered"
  /\ IF req.kind = "byids" /\ req.unauth THEN
       IF ByIdsAuth THEN
         /\ req' = [req EXCEPT !.st = "parked"]
         /\ authWait' = TRUE
         /\ UNCHANGED <<held, claim, cursor, seq, rowSeq>>
       ELSE
         /\ Remove
         /\ req' = None
         /\ cursor' = [cursor EXCEPT ![req.s] = req.to]
         /\ UNCHANGED authWait
     ELSE IF req.kind = "settle" /\ ~req.ex /\ held /\ claim[Other(req.s)]
          /\ followed[Other(req.s)] THEN
       IF ByIdsOnPrune THEN
         /\ Send("byids", req.s, req.to)
         /\ UNCHANGED <<held, claim, seq, rowSeq, cursor, authWait>>
       ELSE
         /\ req' = None
         /\ cursor' = [cursor EXCEPT ![req.s] = req.to]
         /\ UNCHANGED <<held, claim, seq, rowSeq, authWait>>
     ELSE
       /\ IF Stale /\ RereadOnConflict THEN
            /\ req' = [req EXCEPT !.st = "sent", !.start = seq]
            /\ UNCHANGED cursor
          ELSE
            /\ req' = None
            /\ cursor' = IF followed[req.s] THEN [cursor EXCEPT ![req.s] = req.to] ELSE cursor
       /\ IF Stale THEN UNCHANGED <<held, claim, seq, rowSeq>>
          ELSE IF req.kind = "settle" THEN
            (IF req.ex THEN Upsert(req.f) ELSE Remove)
          ELSE IF req.ex /\ InFollowed(req.f) THEN Upsert(req.f)
          ELSE Remove
       /\ UNCHANGED authWait
  /\ UNCHANGED <<inS, budget, head, floor, op, fields, followed, rng>>

(* The auth returns: the byIds request parked as unauthenticated goes out
   again. *)
AuthRestored ==
  /\ req.st = "parked"
  /\ req' = [req EXCEPT !.st = "sent", !.start = seq, !.unauth = FALSE]
  /\ authWait' = FALSE
  /\ UNCHANGED <<inS, budget, head, floor, op, fields, followed, held, claim, cursor, seq, rowSeq, rng>>

(* Eviction or revocation of scope s: the row stays if the other followed
   scope claims it. It is a local drop, not newer server truth, so it does
   not record the sequence. A request in flight for s becomes stale. *)
Leave(s) ==
  /\ followed[s]
  /\ Spend
  /\ followed' = [followed EXCEPT ![s] = FALSE]
  /\ cursor' = [cursor EXCEPT ![s] = -1]
  /\ IF held /\ claim[Other(s)] /\ followed[Other(s)] THEN UNCHANGED <<held, claim, seq, rowSeq>>
     ELSE /\ held' = FALSE /\ UNCHANGED <<claim, seq, rowSeq>>
  /\ req' = IF req.s = s THEN None ELSE req
  /\ rng' = IF rng.s = s THEN NoRange ELSE rng
  /\ authWait' = IF req.s = s THEN FALSE ELSE authWait
  /\ UNCHANGED <<inS, head, floor, op, fields>>

Follow(s) ==
  /\ ~followed[s]
  /\ Spend
  /\ followed' = [followed EXCEPT ![s] = TRUE]
  /\ UNCHANGED <<inS, head, floor, op, fields, held, claim, cursor, seq, rowSeq, req, rng, authWait>>

Next ==
  \/ \E next \in [All -> BOOLEAN] : Write(next)
  \/ ByIdsServe
  \/ RangeServe
  \/ ByIdsReply
  \/ RangeReply
  \/ AuthRestored
  \/ \E s \in Logged : Retention(s) \/ Apply(s) \/ Settle(s) \/ Leave(s) \/ Follow(s)

Spec == Init /\ [][Next]_vars

(* When nothing is in flight and every followed scope is caught up, the
   client holds the row exactly when it is in a followed scope. *)
CaughtUp ==
  /\ Idle
  /\ rng.st = "none"
  /\ \A s \in Logged : followed[s] => (cursor[s] = head[s] /\ floor[s] <= cursor[s])
OverlapExact == CaughtUp => (held <=> InFollowed(inS))
====

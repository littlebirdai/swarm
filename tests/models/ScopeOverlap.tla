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

   Client: per followed scope, a cursor. A log upsert applies the fields it
   carries; every applied log action for the row id (a delete of a row the
   client does not hold included) and every commit of server data records
   the log-apply sequence number for the row id. Eviction and
   revocation are local drops and record nothing. A log
   delete, and a settle prune of a row that another followed scope claims,
   send one byIds request; the server answers later, and other scopes' log
   applies can run before the answer arrives. The answer upserts the row
   when its fields put it in a followed scope and removes it otherwise. An
   answer for a row that another commit wrote after the request was sent is
   read again: the other write may carry older server data than the answer,
   so neither may simply win. Leaving a scope (eviction or revocation) removes the
   row unless the other followed scope claims it.

   Each guard CONSTANT, set to FALSE, must give the counterexample named in
   expectations.json. *)
EXTENDS Integers

CONSTANTS ByIdsOnDelete, \* a log delete goes through byIds, never removes directly
          ByIdsOnPrune,  \* a prune of a row another scope claims goes through byIds
          FreshByIds,    \* an answer never overrides a write made after its request
          RereadOnConflict, \* such an answer is read again, never skipped
          Budget         \* number of server writes, retention runs and scope changes

All == {"S1", "S2", "S3"}
Logged == {"S1", "S2"}
Other(s) == IF s = "S1" THEN "S2" ELSE "S1"

VARIABLES inS, budget, head, floor, op, fields,
          followed, held, claim, cursor, seq, rowSeq, req

vars == <<inS, budget, head, floor, op, fields,
          followed, held, claim, cursor, seq, rowSeq, req>>

None == [st |-> "none", kind |-> "byids", s |-> "S1", start |-> 0, to |-> 0,
         ex |-> FALSE, f |-> [x \in All |-> FALSE]]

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
  /\ claim = [x \in All |-> FALSE]
  /\ cursor = [s \in Logged |-> 0]
  /\ seq = 0
  /\ rowSeq = 0
  /\ req = None

Spend == budget > 0 /\ budget' = budget - 1
Idle == req.st = "none"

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
  /\ UNCHANGED <<floor, followed, held, claim, cursor, seq, rowSeq, req>>

Retention(s) ==
  /\ floor[s] < head[s]
  /\ Spend
  /\ floor' = [floor EXCEPT ![s] = head[s]]
  /\ op' = [op EXCEPT ![s] = "none"]
  /\ UNCHANGED <<inS, head, fields, followed, held, claim, cursor, seq, rowSeq, req>>

(* The server answers a request: a byIds read returns the row wherever it
   is; a settle read returns whether the row is in the settled scope, and
   that scope's head. *)
ByIdsServe ==
  /\ req.st = "sent"
  /\ req' = [req EXCEPT !.st = "answered",
                        !.ex = IF req.kind = "settle" THEN inS[req.s] ELSE \E x \in All : inS[x],
                        !.f = inS,
                        !.to = IF req.kind = "settle" THEN head[req.s] ELSE req.to]
  /\ UNCHANGED <<inS, budget, head, floor, op, fields, followed, held, claim, cursor, seq, rowSeq>>

(* ---------------- Client ---------------- *)

Send(kind, s, to) ==
  req' = [st |-> "sent", kind |-> kind, s |-> s, start |-> seq, to |-> to,
          ex |-> FALSE, f |-> [x \in All |-> FALSE]]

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

(* Apply scope s's log from its cursor. *)
Apply(s) ==
  /\ Idle \/ req.s # s
  /\ followed[s]
  /\ cursor[s] >= 0
  /\ cursor[s] < head[s]
  /\ floor[s] <= cursor[s]
  /\ (op[s] = "del" /\ ByIdsOnDelete /\ held) => Idle
  /\ CASE op[s] = "up" ->
            /\ held' = TRUE
            /\ claim' = fields[s]
            /\ seq' = seq + 1
            /\ rowSeq' = seq + 1
            /\ cursor' = [cursor EXCEPT ![s] = head[s]]
            /\ UNCHANGED req
       [] op[s] = "del" /\ ByIdsOnDelete /\ held ->
            /\ Send("byids", s, head[s])
            /\ UNCHANGED <<held, claim, seq, rowSeq, cursor>>
       [] op[s] = "del" /\ held /\ ~ByIdsOnDelete ->
            /\ Remove
            /\ cursor' = [cursor EXCEPT ![s] = head[s]]
            /\ UNCHANGED req
       [] op[s] = "del" /\ ~held ->
            /\ seq' = seq + 1
            /\ rowSeq' = seq + 1
            /\ cursor' = [cursor EXCEPT ![s] = head[s]]
            /\ UNCHANGED <<held, claim, req>>
       [] OTHER ->
            /\ cursor' = [cursor EXCEPT ![s] = head[s]]
            /\ UNCHANGED <<held, claim, seq, rowSeq, req>>
  /\ UNCHANGED <<inS, budget, head, floor, op, fields, followed>>

(* Settle scope s after retention passed its cursor, or after it was
   followed again: the settle read is a request, and other scopes can apply
   their logs, or leave, before its answer arrives. *)
Settle(s) ==
  /\ Idle
  /\ followed[s]
  /\ cursor[s] = -1 \/ floor[s] > cursor[s]
  /\ Send("settle", s, 0)
  /\ UNCHANGED <<inS, budget, head, floor, op, fields, followed, held, claim, cursor, seq, rowSeq>>

Stale == FreshByIds /\ rowSeq > req.start

(* An answer arrives and commits with the scope's cursor. A settle answer
   for a row that left the scope while another followed scope claims it
   turns into a byIds request. *)
ByIdsReply ==
  /\ req.st = "answered"
  /\ IF req.kind = "settle" /\ ~req.ex /\ held /\ claim[Other(req.s)]
        /\ followed[Other(req.s)] THEN
       IF ByIdsOnPrune THEN
         /\ Send("byids", req.s, req.to)
         /\ UNCHANGED <<held, claim, seq, rowSeq, cursor>>
       ELSE
         /\ req' = None
         /\ cursor' = [cursor EXCEPT ![req.s] = req.to]
         /\ UNCHANGED <<held, claim, seq, rowSeq>>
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
  /\ UNCHANGED <<inS, budget, head, floor, op, fields, followed>>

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
  /\ UNCHANGED <<inS, head, floor, op, fields>>

Follow(s) ==
  /\ ~followed[s]
  /\ Spend
  /\ followed' = [followed EXCEPT ![s] = TRUE]
  /\ UNCHANGED <<inS, head, floor, op, fields, held, claim, cursor, seq, rowSeq, req>>

Next ==
  \/ \E next \in [All -> BOOLEAN] : Write(next)
  \/ ByIdsServe
  \/ ByIdsReply
  \/ \E s \in Logged : Retention(s) \/ Apply(s) \/ Settle(s) \/ Leave(s) \/ Follow(s)

Spec == Init /\ [][Next]_vars

(* When nothing is in flight and every followed scope is caught up, the
   client holds the row exactly when it is in a followed scope. *)
CaughtUp ==
  /\ Idle
  /\ \A s \in Logged : followed[s] => (cursor[s] = head[s] /\ floor[s] <= cursor[s])
OverlapExact == CaughtUp => (held <=> InFollowed(inS))
====

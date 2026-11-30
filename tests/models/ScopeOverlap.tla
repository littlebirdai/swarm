---- MODULE ScopeOverlap ----
(* Interest-scope sync, part 3: one row in two followed scopes, such as a
   task in user:U and project:P, or a task that moves from project:A to
   project:B. The client holds the row once; its local fields claim the
   scopes it was in when the client last read it.

   Server: the row is in S1, S2, both, or neither (deleted). Each write that
   changes the row's membership in a scope moves that scope's one coalesced
   action to the next position, with the fields of the write. Retention can
   drop a scope's actions; the client then settles that scope from a
   snapshot (exact, as ScopeSync.tla proves).

   Client: per scope, a cursor. A log upsert applies the fields it carries.
   A log delete, and a settle prune of a row that another followed scope
   claims, go through one byIds read: when the server returns the row and
   its fields put it in a followed scope, the client upserts it (it moved);
   when the server omits it, the client removes it (it was deleted).

   Each guard CONSTANT, set to FALSE, must give the counterexample named in
   expectations.json. *)
EXTENDS Integers

CONSTANTS ByIdsOnDelete, \* a log delete is checked by byIds, never applied directly
          ByIdsOnPrune,  \* a prune of a row another scope claims is checked by byIds
          Budget         \* number of server writes and retention runs

Scopes == {"S1", "S2"}

VARIABLES inS, budget, head, floor, op, fields,
          held, claim, cursor

vars == <<inS, budget, head, floor, op, fields, held, claim, cursor>>

Exists == \E s \in Scopes : inS[s]

Init ==
  /\ inS = [s \in Scopes |-> s = "S1"]
  /\ budget = Budget
  /\ head = [s \in Scopes |-> 1]
  /\ floor = [s \in Scopes |-> 0]
  /\ op = [s \in Scopes |-> IF s = "S1" THEN "up" ELSE "none"]
  /\ fields = [s \in Scopes |-> [x \in Scopes |-> x = "S1"]]
  /\ held = FALSE
  /\ claim = [s \in Scopes |-> FALSE]
  /\ cursor = [s \in Scopes |-> 0]

Spend == budget > 0 /\ budget' = budget - 1

(* A write sets the row's membership to `next`. *)
Write(next) ==
  /\ next # inS
  /\ Exists
  /\ Spend
  /\ inS' = next
  /\ LET touched(s) == inS[s] \/ next[s] IN
     /\ head' = [s \in Scopes |-> IF touched(s) THEN head[s] + 1 ELSE head[s]]
     /\ op' = [s \in Scopes |->
                 IF ~touched(s) THEN op[s]
                 ELSE IF next[s] THEN "up" ELSE "del"]
     /\ fields' = [s \in Scopes |-> IF touched(s) THEN next ELSE fields[s]]
  /\ UNCHANGED <<floor, held, claim, cursor>>

Retention(s) ==
  /\ floor[s] < head[s]
  /\ Spend
  /\ floor' = [floor EXCEPT ![s] = head[s]]
  /\ op' = [op EXCEPT ![s] = "none"]
  /\ UNCHANGED <<inS, head, fields, held, claim, cursor>>

(* One byIds read: the current row if it exists, which the client keeps
   only when its fields put it in a followed scope (both are followed). *)
ByIds ==
  /\ held' = Exists
  /\ claim' = IF Exists THEN inS ELSE claim

(* Apply scope s's log from its cursor. *)
Apply(s) ==
  /\ cursor[s] < head[s]
  /\ floor[s] <= cursor[s]
  /\ cursor' = [cursor EXCEPT ![s] = head[s]]
  /\ CASE op[s] = "up" ->
            /\ held' = TRUE
            /\ claim' = fields[s]
       [] op[s] = "del" ->
            IF ByIdsOnDelete THEN ByIds
            ELSE /\ held' = FALSE
                 /\ UNCHANGED claim
       [] OTHER -> UNCHANGED <<held, claim>>
  /\ UNCHANGED <<inS, budget, head, floor, op, fields>>

(* Settle scope s from a snapshot after retention passed its cursor. *)
Settle(s) ==
  LET other == CHOOSE x \in Scopes : x # s IN
  /\ floor[s] > cursor[s]
  /\ cursor' = [cursor EXCEPT ![s] = head[s]]
  /\ IF inS[s] THEN
       /\ held' = TRUE
       /\ claim' = inS
     ELSE IF held /\ claim[other] THEN
       IF ByIdsOnPrune THEN ByIds
       ELSE UNCHANGED <<held, claim>>
     ELSE
       /\ held' = FALSE
       /\ UNCHANGED claim
  /\ UNCHANGED <<inS, budget, head, floor, op, fields>>

Next ==
  \/ \E next \in [Scopes -> BOOLEAN] : Write(next)
  \/ \E s \in Scopes : Retention(s) \/ Apply(s) \/ Settle(s)

Spec == Init /\ [][Next]_vars

(* When every followed scope is caught up, the client holds the row exactly
   when it exists in a followed scope. *)
CaughtUp == \A s \in Scopes : cursor[s] = head[s] /\ floor[s] <= cursor[s]
OverlapExact == CaughtUp => (held <=> Exists)
====

---- MODULE ScopeSync ----
(* Interest-scope sync, part 1: the refill protocol of one followed scope
   while the outbox assigns log positions late. ScopeReplica.tla covers the
   windows, the disk and the protections, and takes the exact settle commit
   proved here (RefillExact) as one atomic step. ScopeOverlap.tla covers two
   followed scopes that share a row.

   Server: rows r1, r2 move between scope A (followed) and scope B, or are
   deleted (X). A write that changes a row's membership in A opens a pending
   outbox slot for A; the drain later moves the row's one coalesced action to
   the next position. Retention raises the floor to the head and drops the
   actions below it. Access to A can be revoked and restored.

   Heads: the server pushes the head when it changes. The client keeps the
   latest pushed head (lh) in every state.

   Client machine (the sync host):
     refilling   page 0 (r1, anchor = head), page 1 (r2)
     settling    settle pages: the lowest action above the settle cursor
                 while two or more remain; the last page returns the rest,
                 every pending slot (busy when more than PendCap), the head,
                 and resync when the floor passed the anchor
     backfilling one range read above the cursor
     live, breaker, evicted, revoked
   Replies travel in `net` and can arrive after a restart, a host change
   (failover or reload), or a sign-out; the attempt and the account epoch
   fence them.

   Environment events share one budget, so every behavior becomes quiet.
   Each guard CONSTANT, set to FALSE, must give the counterexample named in
   expectations.json. *)
EXTENDS Integers, FiniteSets

CONSTANTS FenceAttempts,   \* drop replies of an earlier attempt
          IncludePending,  \* the last settle page includes pending slots
          RestartOnFloor,  \* a floor above the anchor restarts the refill
          TrackLatestHead, \* keep pushed heads while a read is in flight
          EpochFence,      \* drop replies of the previous account
          BreakerCools,    \* the breaker closes after its cooldown
          AuthReissue,     \* a parked request is reissued when the auth returns
          LevelAuthReissue, \* it is reissued whenever signed in, visible and with heads a=1, not only on an edge
          AuthBackoff,     \* consecutive unauthenticated replies park the reissue at the count bound
          AuthCap,         \* the count of consecutive unauthenticated replies that parks the reissue
          MaxFail,         \* consecutive failures that open the breaker
          PendCap,         \* pending slots above this make the settle busy
          Budget           \* number of environment events

Rows == {"r1", "r2"}
Order == <<"r1", "r2">>
Active == {"refilling", "settling", "backfilling", "live", "breaker"}

VARIABLES
  home, pend, logPos, logUp, head, floor, access, budget,
  pushed, lh, authWait, authFails, signedIn, visible, headsOn,
  st, att, acct, anchor, nextPage, seen, sfrom, sacc, fails, net,
  held, cur, badSettle

server == <<home, pend, logPos, logUp, head, floor, access>>
heads == <<pushed, lh, authWait, authFails, signedIn, visible, headsOn>>
machine == <<st, att, acct, anchor, nextPage, seen, sfrom, sacc, fails>>
store == <<held, cur>>
vars == <<server, budget, heads, machine, net, store, badSettle>>

NoRows == [r \in Rows |-> FALSE]
NoOps == [r \in Rows |-> "none"]
InA(r) == home[r] = "A"
Refused == ~access \/ acct = 1

Init ==
  /\ home = [r \in Rows |-> "A"]
  /\ pend = NoRows
  /\ head = 2
  /\ floor \in {0, 2}
  /\ logPos = [r \in Rows |-> IF floor = 0 THEN (IF r = "r1" THEN 1 ELSE 2) ELSE 0]
  /\ logUp = [r \in Rows |-> TRUE]
  /\ access = TRUE
  /\ budget = Budget
  /\ pushed = 0
  /\ lh = 0
  /\ authWait = FALSE
  /\ authFails = 0
  /\ signedIn = TRUE
  /\ visible = TRUE
  /\ headsOn = FALSE
  /\ st = "refilling"
  /\ att = 1
  /\ acct = 0
  /\ anchor = 0
  /\ nextPage = 0
  /\ seen = NoRows
  /\ sfrom = 0
  /\ sacc = NoOps
  /\ fails = 0
  /\ net = {}
  /\ held = NoRows
  /\ cur = -1
  /\ badSettle = FALSE

Spend == budget > 0 /\ budget' = budget - 1

(* A restart, a revocation, an eviction, a host change and a sign-out drop
   the parked request with the attempt: each clears authWait and the auth
   failure count. *)
Restart ==
  /\ st' = "refilling"
  /\ att' = att + 1
  /\ anchor' = 0
  /\ nextPage' = 0
  /\ seen' = NoRows
  /\ sfrom' = 0
  /\ sacc' = NoOps
  /\ fails' = 0
  /\ authWait' = FALSE
  /\ authFails' = 0

AuthOK == signedIn /\ visible /\ headsOn

After(c) == IF lh > c THEN "backfilling" ELSE "live"

(* ---------------- Server and environment ---------------- *)

Move(r) ==
  /\ home[r] \in {"A", "B"}
  /\ Spend
  /\ home' = [home EXCEPT ![r] = IF @ = "A" THEN "B" ELSE "A"]
  /\ pend' = [pend EXCEPT ![r] = TRUE]
  /\ UNCHANGED <<logPos, logUp, head, floor, access, heads, machine, net, store, badSettle>>

Delete(r) ==
  /\ home[r] \in {"A", "B"}
  /\ Spend
  /\ home' = [home EXCEPT ![r] = "X"]
  /\ pend' = [pend EXCEPT ![r] = @ \/ home[r] = "A"]
  /\ UNCHANGED <<logPos, logUp, head, floor, access, heads, machine, net, store, badSettle>>

Drain(r) ==
  /\ pend[r]
  /\ head' = head + 1
  /\ logPos' = [logPos EXCEPT ![r] = head + 1]
  /\ logUp' = [logUp EXCEPT ![r] = InA(r)]
  /\ pend' = [pend EXCEPT ![r] = FALSE]
  /\ UNCHANGED <<home, floor, access, budget, heads, machine, net, store, badSettle>>

Retention ==
  /\ floor < head
  /\ Spend
  /\ floor' = head
  /\ logPos' = [r \in Rows |-> 0]
  /\ UNCHANGED <<home, pend, logUp, head, access, heads, machine, net, store, badSettle>>

Revoke ==
  /\ access
  /\ Spend
  /\ access' = FALSE
  /\ UNCHANGED <<home, pend, logPos, logUp, head, floor, heads, machine, net, store, badSettle>>

Restore ==
  /\ ~access
  /\ Spend
  /\ access' = TRUE
  /\ UNCHANGED <<home, pend, logPos, logUp, head, floor, heads, machine, net, store, badSettle>>

(* The reissue on an edge only: the first heads reply after a sign-in, the
   sign-in itself, or the page becoming visible. *)
EdgeReissue == authWait /\ AuthReissue /\ ~LevelAuthReissue

(* The heads subscription pushes each new head; its first reply carries
   a = 1 even when the head did not move. The first reply is an edge: it
   resets the auth failure count. *)
HeadPush ==
  /\ acct = 0
  /\ signedIn
  /\ st \in Active
  /\ pushed # head
  /\ pushed' = head
  /\ lh' = IF ~TrackLatestHead /\ st \in {"settling", "backfilling"} THEN lh ELSE head
  /\ headsOn' = TRUE
  /\ authWait' = IF ~headsOn /\ EdgeReissue THEN FALSE ELSE authWait
  /\ authFails' = IF ~headsOn THEN 0 ELSE authFails
  /\ UNCHANGED <<server, budget, signedIn, visible, machine, net, store, badSettle>>

HeadsReply ==
  /\ signedIn
  /\ ~headsOn
  /\ headsOn' = TRUE
  /\ authWait' = IF EdgeReissue THEN FALSE ELSE authWait
  /\ authFails' = 0
  /\ UNCHANGED <<server, budget, pushed, lh, signedIn, visible, machine, net, store, badSettle>>

(* ---------------- Requests: the server reads now, the reply arrives later ---------------- *)

Mine(m) == m.att = att /\ m.acct = acct
Outstanding == \E m \in net : Mine(m)
CanSend == ~Outstanding /\ Cardinality(net) < 2 /\ ~authWait

Reply(k, idx, val, h, act, nh, truth, resync, rev, fail, last) ==
  [k |-> k, att |-> att, acct |-> acct, idx |-> idx, val |-> val,
   h |-> h, act |-> act, nh |-> nh, truth |-> truth, resync |-> resync,
   rev |-> rev, fail |-> fail, last |-> last, unauth |-> FALSE]

(* The server answers now; the reply arrives later. A spent budget can turn
   the answer into a transient failure or into "unauthenticated" (a token
   refresh: the window stays signed in). A window without a token gets
   "unauthenticated" for every request. *)
Unauth(msg) ==
  [msg EXCEPT !.unauth = TRUE, !.act = NoOps, !.truth = NoRows,
         !.val = FALSE, !.rev = FALSE, !.resync = FALSE]

Send(msg, fail) ==
  \/ /\ ~signedIn
     /\ net' = net \cup {Unauth(msg)}
     /\ UNCHANGED <<server, budget, heads, machine, store, badSettle>>
  \/ /\ (fail => Spend)
     /\ (~fail => UNCHANGED budget)
     /\ net' = net \cup {msg}
     /\ UNCHANGED <<server, heads, machine, store, badSettle>>
  \/ /\ ~fail
     /\ Spend
     /\ net' = net \cup {Unauth(msg)}
     /\ UNCHANGED <<server, heads, machine, store, badSettle>>

RequestPage ==
  /\ st = "refilling"
  /\ nextPage < 2
  /\ CanSend
  /\ \E fail \in BOOLEAN :
       Send(Reply("page", nextPage, InA(Order[nextPage + 1]) /\ ~Refused,
                  IF nextPage = 0 THEN head ELSE 0, NoOps, 0, NoRows,
                  FALSE, Refused, fail /\ ~Refused, FALSE), fail)

Op(r) == IF logUp[r] THEN "up" ELSE "del"
Above(from) == {r \in Rows : logPos[r] > from}
Lowest(from) == CHOOSE r \in Above(from) : \A x \in Above(from) : logPos[r] <= logPos[x]
Pending == {r \in Rows : pend[r]}

Busy == IncludePending /\ Cardinality(Pending) > PendCap /\ Cardinality(Above(sfrom)) < 2 /\ floor <= anchor

(* A busy settle is a failure the client retries after backoff; each busy
   reply spends the budget, and with none left the client waits for the
   drain. *)
RequestSettle ==
  /\ st = "settling"
  /\ CanSend
  /\ (Busy => budget > 0)
  /\ \E fail \in BOOLEAN :
       LET resync == floor > anchor
           more == Cardinality(Above(sfrom)) >= 2
           busy == Busy
           act == IF more THEN [r \in Rows |-> IF r = Lowest(sfrom) THEN Op(r) ELSE "none"]
                  ELSE [r \in Rows |->
                          IF IncludePending /\ pend[r] THEN (IF InA(r) THEN "up" ELSE "del")
                          ELSE IF logPos[r] > sfrom THEN Op(r) ELSE "none"]
       IN
       Send(Reply("settle", 0, FALSE, IF more THEN logPos[Lowest(sfrom)] ELSE 0,
                  IF Refused \/ resync THEN NoOps ELSE act,
                  IF Refused \/ more THEN 0 ELSE head,
                  IF Refused \/ more THEN NoRows ELSE [r \in Rows |-> InA(r)],
                  resync /\ ~Refused, Refused,
                  (fail \/ busy) /\ ~Refused,
                  ~more), fail \/ (busy /\ ~Refused))

RequestRange ==
  /\ st = "backfilling"
  /\ CanSend
  /\ Send(Reply("range", 0, FALSE, cur,
                IF Refused THEN NoOps
                ELSE [r \in Rows |-> IF logPos[r] > cur THEN Op(r) ELSE "none"],
                head, NoRows, floor > cur /\ ~Refused, Refused, FALSE, TRUE),
          FALSE)

(* ---------------- Client: receive a reply ---------------- *)

Fresh(m) ==
  /\ (FenceAttempts => m.att = att)
  /\ (EpochFence => m.acct = acct)
  /\ CASE m.k = "page" -> st = "refilling" /\ m.idx = nextPage
       [] m.k = "settle" -> st = "settling"
       [] OTHER -> st = "backfilling" /\ m.h = cur

Purge ==
  /\ st' = "revoked"
  /\ held' = NoRows
  /\ cur' = -1
  /\ authWait' = FALSE
  /\ authFails' = 0
  /\ UNCHANGED <<att, acct, anchor, nextPage, seen, sfrom, sacc, fails>>

Failed ==
  /\ fails' = fails + 1
  /\ st' = IF fails + 1 >= MaxFail THEN "breaker" ELSE st
  /\ authFails' = IF fails + 1 >= MaxFail THEN 0 ELSE authFails
  /\ UNCHANGED <<att, acct, anchor, nextPage, seen, sfrom, sacc, store>>

ApplyPage(m) ==
  LET r == Order[m.idx + 1] IN
  /\ anchor' = IF m.idx = 0 THEN m.h ELSE anchor
  /\ seen' = [seen EXCEPT ![r] = m.val]
  /\ nextPage' = nextPage + 1
  /\ sfrom' = IF m.idx = 0 THEN m.h ELSE sfrom
  /\ st' = IF m.idx = 1 THEN "settling" ELSE st
  /\ fails' = 0
  /\ held' = [held EXCEPT ![r] = @ \/ m.val]
  /\ UNCHANGED <<att, acct, sacc, cur>>

ApplySettlePage(m) ==
  /\ sacc' = [r \in Rows |-> IF m.act[r] = "none" THEN sacc[r] ELSE m.act[r]]
  /\ sfrom' = m.h
  /\ fails' = 0
  /\ UNCHANGED <<st, att, acct, anchor, nextPage, seen, store>>

ApplySettleLast(m) ==
  LET final == [r \in Rows |->
                  IF m.act[r] # "none" THEN m.act[r] = "up"
                  ELSE IF sacc[r] # "none" THEN sacc[r] = "up"
                  ELSE seen[r]]
  IN
  /\ badSettle' = (badSettle \/ \E r \in Rows : final[r] # m.truth[r])
  /\ st' = After(m.nh)
  /\ fails' = 0
  /\ held' = final
  /\ cur' = m.nh
  /\ UNCHANGED <<att, acct, anchor, nextPage, seen, sfrom, sacc>>

ApplyRange(m) ==
  /\ st' = After(m.nh)
  /\ held' = [r \in Rows |->
                CASE m.act[r] = "up" -> TRUE
                  [] m.act[r] = "del" -> FALSE
                  [] OTHER -> held[r]]
  /\ cur' = m.nh
  /\ UNCHANGED <<att, acct, anchor, nextPage, seen, sfrom, sacc, fails, badSettle>>

Receive ==
  \E m \in net :
    /\ net' = net \ {m}
    /\ IF ~Fresh(m) THEN UNCHANGED <<machine, store, badSettle, authWait, authFails>>
       ELSE IF m.unauth THEN
         /\ authWait' = TRUE
         /\ authFails' = authFails + 1
         /\ UNCHANGED <<machine, store, badSettle>>
       ELSE IF m.rev THEN Purge /\ UNCHANGED badSettle
       ELSE IF m.fail THEN Failed /\ UNCHANGED <<badSettle, authWait>>
       ELSE IF m.resync /\ (m.k = "range" \/ RestartOnFloor) THEN
         Restart /\ UNCHANGED <<acct, store, badSettle>>
       ELSE IF m.k = "page" THEN
         ApplyPage(m) /\ UNCHANGED <<badSettle, authWait>> /\ authFails' = 0
       ELSE IF m.k = "settle" /\ ~m.last THEN
         ApplySettlePage(m) /\ UNCHANGED <<badSettle, authWait>> /\ authFails' = 0
       ELSE IF m.k = "settle" THEN
         ApplySettleLast(m) /\ UNCHANGED authWait /\ authFails' = 0
       ELSE ApplyRange(m) /\ UNCHANGED authWait /\ authFails' = 0
  /\ UNCHANGED <<server, budget, pushed, lh, signedIn, visible, headsOn>>

(* Level-triggered: while a request is parked, the window is signed in, the
   page is visible and the latest heads said a = 1, the request is reissued
   from the same page or cursor. The token can refresh and the heads can
   flip to a = 1 before the unauthenticated reply lands, so no edge may be
   required. Consecutive unauthenticated replies with no edge between them
   park the reissue at the count bound: an ok reply or an edge resets the
   count. *)
AuthRestored ==
  /\ authWait
  /\ AuthReissue
  /\ LevelAuthReissue
  /\ AuthOK
  /\ (AuthBackoff => authFails < AuthCap)
  /\ authWait' = FALSE
  /\ UNCHANGED <<server, budget, pushed, lh, authFails, signedIn, visible, headsOn,
                 machine, net, store, badSettle>>

(* The Convex client signs out and in again; signing out spends the budget,
   so the window ends signed in. The heads subscription restarts with it. *)
AuthFlip ==
  /\ acct = 0
  /\ IF signedIn THEN Spend ELSE UNCHANGED budget
  /\ signedIn' = ~signedIn
  /\ headsOn' = FALSE
  /\ pushed' = 0
  /\ lh' = 0
  /\ authWait' = IF ~signedIn /\ EdgeReissue THEN FALSE ELSE authWait
  /\ authFails' = IF ~signedIn THEN 0 ELSE authFails
  /\ UNCHANGED <<server, visible, machine, net, store, badSettle>>

(* The page is hidden (spends the budget) and shown again. The edge that
   reissues a parked request is hidden to visible, matching AuthFlip's
   sign-in edge; it also resets the auth failure count. Showing the page
   needs no token, so the show half fires on any account. *)
Visibility ==
  /\ IF visible THEN (acct = 0 /\ Spend) ELSE UNCHANGED budget
  /\ visible' = ~visible
  /\ authWait' = IF ~visible /\ EdgeReissue THEN FALSE ELSE authWait
  /\ authFails' = IF ~visible THEN 0 ELSE authFails
  /\ UNCHANGED <<server, pushed, lh, signedIn, headsOn, machine, net, store, badSettle>>

Behind ==
  /\ st = "live"
  /\ lh > cur
  /\ st' = "backfilling"
  /\ UNCHANGED <<server, budget, heads, att, acct, anchor, nextPage, seen, sfrom, sacc, fails, net, store, badSettle>>

(* ---------------- Host changes, accounts and subscriptions ---------------- *)

(* A failover or a reload: the new host has a fresh heads subscription and a
   new attempt, and starts from its cursor (a range read that may answer
   resync), or refills without one. It never reads the server floor. *)
HostChange ==
  /\ acct = 0
  /\ st \in Active
  /\ Spend
  /\ pushed' = 0
  /\ lh' = 0
  /\ headsOn' = FALSE
  /\ IF cur = -1 THEN Restart
     ELSE /\ st' = "backfilling" /\ att' = att + 1
          /\ authWait' = FALSE
          /\ authFails' = 0
          /\ UNCHANGED <<anchor, nextPage, seen, sfrom, sacc, fails>>
  /\ UNCHANGED <<server, acct, signedIn, visible, net, store, badSettle>>

(* Sign-out clears the store. The next account cannot read A; it starts its
   own attempt numbering and asks for A once. *)
SignOut ==
  /\ acct = 0
  /\ Spend
  /\ acct' = 1
  /\ st' = "refilling"
  /\ att' = 1
  /\ anchor' = 0
  /\ nextPage' = 0
  /\ seen' = NoRows
  /\ sfrom' = 0
  /\ sacc' = NoOps
  /\ fails' = 0
  /\ held' = NoRows
  /\ cur' = -1
  /\ pushed' = 0
  /\ lh' = 0
  /\ authWait' = FALSE
  /\ authFails' = 0
  /\ headsOn' = FALSE
  /\ signedIn' = TRUE
  /\ UNCHANGED <<server, visible, net, badSettle>>

Evict ==
  /\ acct = 0
  /\ st \in Active
  /\ Spend
  /\ st' = "evicted"
  /\ att' = att + 1
  /\ held' = NoRows
  /\ cur' = -1
  /\ authWait' = FALSE
  /\ authFails' = 0
  /\ UNCHANGED <<server, acct, pushed, lh, signedIn, visible, headsOn, anchor, nextPage, seen, sfrom, sacc, fails, net, badSettle>>

Resubscribe ==
  /\ acct = 0
  /\ st = "evicted" \/ (st = "revoked" /\ access)
  /\ Spend
  /\ Restart
  /\ UNCHANGED <<server, acct, heads, net, store, badSettle>>

(* The breaker closes after its cooldown into a fresh attempt, half open:
   one more failure opens it again. *)
Cooldown ==
  /\ st = "breaker"
  /\ BreakerCools
  /\ st' = "refilling"
  /\ att' = att + 1
  /\ anchor' = 0
  /\ nextPage' = 0
  /\ seen' = NoRows
  /\ sfrom' = 0
  /\ sacc' = NoOps
  /\ fails' = MaxFail - 1
  /\ authWait' = FALSE
  /\ authFails' = 0
  /\ UNCHANGED <<server, budget, pushed, lh, signedIn, visible, headsOn, acct, net, store, badSettle>>

Protocol ==
  \/ \E r \in Rows : Drain(r)
  \/ HeadPush
  \/ HeadsReply
  \/ RequestPage
  \/ RequestSettle
  \/ RequestRange
  \/ Receive
  \/ Behind
  \/ Cooldown
  \/ AuthRestored

Environment ==
  \/ \E r \in Rows : Move(r) \/ Delete(r)
  \/ Retention
  \/ Revoke
  \/ Restore
  \/ HostChange
  \/ SignOut
  \/ Evict
  \/ Resubscribe
  \/ AuthFlip
  \/ Visibility

Next == Protocol \/ Environment

Fairness ==
  /\ \A r \in Rows : WF_vars(Drain(r))
  /\ WF_vars(HeadPush)
  /\ WF_vars(RequestPage)
  /\ WF_vars(RequestSettle)
  /\ WF_vars(RequestRange)
  /\ WF_vars(Receive)
  /\ WF_vars(Behind)
  /\ WF_vars(Cooldown)
  /\ WF_vars(HeadsReply)
  /\ WF_vars(AuthRestored)
  /\ WF_vars(AuthFlip)
  /\ WF_vars(Visibility)

Spec == Init /\ [][Next]_vars
LiveSpec == Spec /\ Fairness

(* ---------------- Rules ---------------- *)

Quiet == st = "live" /\ cur = head /\ \A r \in Rows : ~pend[r]

(* A settle commit holds exactly the rows the server held in A at the last
   settle read. *)
RefillExact == ~badSettle

(* A caught-up live scope with no pending slots holds exactly the server's
   rows of A. *)
LiveExact == Quiet => \A r \in Rows : held[r] <=> InA(r)

NoCrossAccount == acct = 1 => \A r \in Rows : ~held[r]

RevokedGone == st = "revoked" => \A r \in Rows : ~held[r]

(* The auth backoff parks the reissue at the count bound: without the
   backoff the count grows with every consecutive unauthenticated reply. *)
AuthFailsCapped == authFails <= AuthCap

(* The parked entry is the backoff's own resting state: it waits for the
   next edge (5.3), and the wall-clock timer behind authRetryAt is not
   modeled, so a park at the bound counts as settled. *)
Settled ==
  \/ st \in {"evicted", "revoked"}
  \/ (authWait /\ authFails >= AuthCap)
  \/ (Quiet /\ \A r \in Rows : held[r] <=> InA(r))

Converges == <>[]Settled
====

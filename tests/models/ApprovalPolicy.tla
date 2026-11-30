---- MODULE ApprovalPolicy ----
(* One agent session under an approval policy (docs/architecture/approval-policy.md).
   The server holds the policy and a version that increases on every change.
   The machine holds a view of the policy that a subscription pushes to it.
   A push can arrive late or be lost, and the subscription can disconnect.
   The agent sends one tool request at a time. The machine decides it, or
   opens a card when the decision is "ask". People answer a card from the
   web or by typing into the agent's terminal. The session can stop and
   resume. A team ban is a floor that the machine owner cannot loosen.

   Each guard constant is TRUE in the design. Each guard-removal
   configuration sets one guard to FALSE, and TLC finds the rule it breaks.
   The invariants judge every outcome against the policy that the server
   holds at that moment, evaluated with the design order (Truth). *)
EXTENDS Naturals

CONSTANTS
  IsolatedLaunch,     \* launch, resume and mode switch never skip the decision
  LiveLookup,         \* the decision reads the server policy, not the machine view
  NoSnapshot,         \* a resumed session reads live policy, not a stored level
  FailClosed,         \* a lookup error, unknown thread or disconnect gives deny
  ServerRecheck,      \* the server evaluates live policy again before it accepts an allow answer
  FloorFirst,         \* a team ban is checked before the machine owner's level
  HookFirst,          \* the Swarm deny and never check runs before the agent's own judgment
  OpaqueDeny,         \* an opaque call is denied when a relevant deny rule exists
  RoleCheck,          \* only the session owner answers; typing into the terminal cannot answer
  OneCardPerRequest,  \* a repeated delivery of the same request joins its open card
  NoProviderMemory,   \* "remember" saves a Swarm rule, never a provider-native allow
  UnattendedTimeout,  \* an unattended ask is declined when the timeout expires
  Track,              \* record reached events for the reachability configuration
  MaxVersion          \* model bound: last policy version

Levels == {"always_allow", "agent_decides", "always_ask", "never"}
Kinds == {"plain", "denied", "opaque"}
Actors == {"owner", "mate", "typist"}
NoView == [lv |-> "none", ban |-> FALSE, deny |-> FALSE, mo |-> FALSE, ver |-> 0]

VARIABLES
  level,     \* server: effective level from the team, user and default layers
  ban,       \* server: a team-enforced never or team deny covers the action
  deny,      \* server: a deny rule matches the denied kind and is relevant to opaque calls
  mo,        \* server: the machine owner set always_allow for the action
  ver,       \* server: policy_version
  view,      \* machine: last policy the subscription delivered (NoView after resume)
  push,      \* channel: the push in flight, or NoView
  conn,      \* machine: the subscription is connected
  attended,  \* launch flag: FALSE for scheduled, workflow, anchor and subagent runs
  run,       \* agent process: "live" or "stopped"
  resumed,   \* the process was resumed at least once
  snap,      \* level stored at launch (read only when NoSnapshot is FALSE)
  bypass,    \* the agent runs in a mode that skips the decision
  pmem,      \* the provider remembers an allow and stops asking
  rst,       \* request: "idle", "pending", "asked" or "done"
  kind,      \* request kind
  safe,      \* the agent's own judgment of the request
  err,       \* the lookup for this request fails (error, unknown thread, auth)
  cards,     \* open or answered cards for this request
  answered,  \* answers accepted for this request
  applied,   \* answers the agent received for this request
  bad,       \* names of the rules that an outcome broke
  seen       \* reached events (Track only)

vars == <<level, ban, deny, mo, ver, view, push, conn, attended, run, resumed,
          snap, bypass, pmem, rst, kind, safe, err, cards, answered, applied, bad, seen>>

Server == [lv |-> level, ban |-> ban, deny |-> deny, mo |-> mo, ver |-> ver]

Eval(p, k, s, floor, hook, opq) ==
  LET lv == IF p.mo THEN "always_allow" ELSE p.lv IN
  IF ~hook /\ lv = "agent_decides" /\ s THEN "allow"
  ELSE IF p.ban /\ (floor \/ ~p.mo) THEN "deny"
  ELSE IF k = "denied" /\ p.deny THEN "deny"
  ELSE IF k = "opaque" /\ p.deny /\ opq THEN "deny"
  ELSE IF lv = "never" THEN "deny"
  ELSE IF lv = "always_ask" THEN "ask"
  ELSE IF lv = "always_allow" THEN "allow"
  ELSE IF s THEN "allow"
  ELSE "ask"

Truth == Eval(Server, kind, safe, TRUE, TRUE, TRUE)

Source ==
  IF resumed /\ ~NoSnapshot THEN [Server EXCEPT !.lv = snap, !.mo = FALSE]
  ELSE IF LiveLookup THEN Server
  ELSE view

Broken(how) ==
  { r \in {"DenylistNeverAllowed", "TeamFloorHolds", "OpaqueDenied", "AllowMatchesLivePolicy", "ErrorAlwaysDenies"} :
      \/ r = "DenylistNeverAllowed" /\ kind = "denied" /\ deny
      \/ r = "TeamFloorHolds" /\ ban
      \/ r = "OpaqueDenied" /\ kind = "opaque" /\ deny
      \/ r = "AllowMatchesLivePolicy" /\ (Truth = "deny" \/ (how = "auto" /\ Truth = "ask"))
      \/ r = "ErrorAlwaysDenies" /\ err }

LaunchBypass(lv) == ~IsolatedLaunch /\ lv = "always_allow"

Init ==
  /\ level \in Levels
  /\ ban \in BOOLEAN
  /\ deny \in BOOLEAN
  /\ mo \in BOOLEAN
  /\ ver = 1
  /\ view = Server
  /\ push = NoView
  /\ conn = TRUE
  /\ attended \in BOOLEAN
  /\ run = "live"
  /\ resumed = FALSE
  /\ snap = level
  /\ bypass = LaunchBypass(IF mo THEN "always_allow" ELSE level)
  /\ pmem = FALSE
  /\ rst = "idle"
  /\ kind = "plain"
  /\ safe = FALSE
  /\ err = FALSE
  /\ cards = 0
  /\ answered = 0
  /\ applied = 0
  /\ bad = {}
  /\ seen = {}

Mark(e) == seen' = IF Track THEN seen \cup e ELSE seen

ReqVars == <<rst, kind, safe, err, cards, answered, applied>>
MachVars == <<view, push, conn>>
RunVars == <<attended, run, resumed, snap, bypass, pmem>>
PolVars == <<level, ban, deny, mo, ver>>

Change(l, b, d, m) ==
  /\ ver < MaxVersion
  /\ <<l, b, d, m>> # <<level, ban, deny, mo>>
  /\ level' = l /\ ban' = b /\ deny' = d /\ mo' = m
  /\ ver' = ver + 1
  /\ push' = [lv |-> l, ban |-> b, deny |-> d, mo |-> m, ver |-> ver + 1]

SetPolicy(l, b, d, m) ==
  /\ Change(l, b, d, m)
  /\ UNCHANGED <<view, conn, RunVars, ReqVars, bad, seen>>

Deliver ==
  /\ push # NoView /\ conn
  /\ view' = push /\ push' = NoView
  /\ UNCHANGED <<conn, PolVars, RunVars, ReqVars, bad, seen>>

DropPush ==
  /\ push # NoView
  /\ push' = NoView
  /\ UNCHANGED <<view, conn, PolVars, RunVars, ReqVars, bad, seen>>

Disconnect ==
  /\ conn
  /\ conn' = FALSE
  /\ UNCHANGED <<view, push, PolVars, RunVars, ReqVars, bad, seen>>

Reconnect ==
  /\ ~conn
  /\ conn' = TRUE /\ view' = Server /\ push' = NoView
  /\ UNCHANGED <<PolVars, RunVars, ReqVars, bad, seen>>

SwitchMode ==
  /\ ~IsolatedLaunch /\ run = "live" /\ ~bypass
  /\ bypass' = TRUE
  /\ UNCHANGED <<PolVars, MachVars, attended, run, resumed, snap, pmem, ReqVars, bad, seen>>

Issue(k, s, e) ==
  /\ run = "live" /\ rst \in {"idle", "done"}
  /\ kind' = k /\ safe' = s /\ err' = e
  /\ cards' = 0 /\ answered' = 0
  /\ IF bypass \/ (pmem /\ k = "plain")
       THEN /\ rst' = "done" /\ applied' = 1
            /\ bad' = bad \cup Broken("auto")
       ELSE /\ rst' = "pending" /\ applied' = 0 /\ bad' = bad
  /\ UNCHANGED <<PolVars, MachVars, RunVars, seen>>

Decide ==
  /\ rst = "pending" /\ run = "live"
  /\ LET out ==
           IF err \/ (~LiveLookup /\ (~conn \/ view = NoView))
             THEN IF FailClosed THEN "deny" ELSE "ask"
           ELSE Eval(Source, kind, safe, FloorFirst, HookFirst, OpaqueDeny)
     IN /\ IF out = "ask"
             THEN /\ rst' = "asked" /\ cards' = 1 /\ applied' = 0 /\ bad' = bad
                  /\ Mark(IF level = "always_ask" /\ ~err THEN {"AlwaysAsked"} ELSE {})
             ELSE /\ rst' = "done" /\ cards' = 0 /\ applied' = 1
                  /\ bad' = IF out = "allow" THEN bad \cup Broken("auto") ELSE bad
                  /\ Mark(IF out = "allow" /\ level = "agent_decides" /\ ~mo /\ ~err THEN {"AgentDecided"} ELSE {})
  /\ UNCHANGED <<PolVars, MachVars, RunVars, kind, safe, err, answered>>

RepeatDelivery ==
  /\ rst = "asked" /\ cards = 1 /\ ~OneCardPerRequest
  /\ cards' = 2
  /\ UNCHANGED <<PolVars, MachVars, RunVars, rst, kind, safe, err, answered, applied, bad, seen>>

Settle(allowIt, who, remember) ==
  /\ applied' = applied + 1
  /\ bad' = bad
       \cup (IF allowIt THEN Broken("answer") ELSE {})
       \cup (IF allowIt /\ who # "owner" THEN {"OnlyOwnerAllows"} ELSE {})
       \cup (IF applied + 1 > 1 THEN {"AppliedAtMostOnce"} ELSE {})
  /\ pmem' = (pmem \/ (allowIt /\ remember /\ ~NoProviderMemory))

Answer(who, allowIt, remember) ==
  /\ rst = "asked" /\ run = "live" /\ applied < 2
  /\ who = "typist" => ~RoleCheck
  /\ who = "mate" => ~RoleCheck
  /\ IF who = "typist"
       THEN /\ answered' = answered
            /\ rst' = rst
       ELSE /\ answered < cards
            /\ answered' = answered + 1
            /\ rst' = IF answered + 1 = cards THEN "done" ELSE "asked"
  /\ LET live == Eval(Server, kind, safe, FloorFirst, HookFirst, OpaqueDeny)
         grant == allowIt /\ (who = "typist" \/ ~ServerRecheck \/ live # "deny")
     IN /\ Settle(grant, who, remember)
        /\ Mark(IF allowIt /\ ~grant THEN {"RecheckRefused"} ELSE {})
  /\ UNCHANGED <<PolVars, MachVars, attended, run, resumed, snap, bypass, kind, safe, err, cards>>

Recheck ==
  /\ rst = "asked" /\ run = "live" /\ answered < cards
  /\ Eval(Server, kind, safe, FloorFirst, HookFirst, OpaqueDeny) = "deny"
  /\ rst' = "done" /\ answered' = cards
  /\ Settle(FALSE, "owner", FALSE)
  /\ Mark({"Rechecked"})
  /\ UNCHANGED <<PolVars, MachVars, attended, run, resumed, snap, bypass, kind, safe, err, cards>>

Timeout ==
  /\ rst = "asked" /\ ~attended /\ UnattendedTimeout /\ answered < cards
  /\ rst' = "done" /\ answered' = cards
  /\ Settle(FALSE, "owner", FALSE)
  /\ Mark({"TimedOut"})
  /\ UNCHANGED <<PolVars, MachVars, attended, run, resumed, snap, bypass, kind, safe, err, cards>>

Stop ==
  /\ run = "live"
  /\ run' = "stopped"
  /\ rst' = IF rst \in {"pending", "asked"} THEN "done" ELSE rst
  /\ answered' = IF rst = "asked" THEN cards ELSE answered
  /\ UNCHANGED <<PolVars, MachVars, attended, resumed, snap, bypass, pmem, kind, safe, err, cards, applied, bad, seen>>

Resume ==
  /\ run = "stopped"
  /\ run' = "live" /\ resumed' = TRUE
  /\ view' = IF LiveLookup THEN NoView ELSE Server
  /\ push' = NoView
  /\ bypass' = LaunchBypass(IF NoSnapshot THEN (IF mo THEN "always_allow" ELSE level) ELSE snap)
  /\ UNCHANGED <<PolVars, conn, attended, snap, pmem, ReqVars, bad, seen>>

Next ==
  \/ \E l \in Levels, b, d, m \in BOOLEAN : SetPolicy(l, b, d, m)
  \/ Deliver \/ DropPush \/ Disconnect \/ Reconnect \/ SwitchMode
  \/ \E k \in Kinds, s, e \in BOOLEAN : Issue(k, s, e)
  \/ Decide \/ RepeatDelivery \/ Recheck \/ Timeout \/ Stop \/ Resume
  \/ \E w \in Actors, a, r \in BOOLEAN : Answer(w, a, r)

Spec == Init /\ [][Next]_vars

OwnerAnswers == \E a, r \in BOOLEAN : Answer("owner", a, r)

FairSpec ==
  /\ Spec
  /\ WF_vars(Decide)
  /\ WF_vars(Timeout)
  /\ WF_vars(attended /\ OwnerAnswers)

DenylistNeverAllowed == "DenylistNeverAllowed" \notin bad
TeamFloorHolds == "TeamFloorHolds" \notin bad
OpaqueDenied == "OpaqueDenied" \notin bad
AllowMatchesLivePolicy == "AllowMatchesLivePolicy" \notin bad
ErrorAlwaysDenies == "ErrorAlwaysDenies" \notin bad
OnlyOwnerAllows == "OnlyOwnerAllows" \notin bad
AppliedAtMostOnce == "AppliedAtMostOnce" \notin bad

AskSettles == (rst = "asked") ~> (rst # "asked")

NoAlwaysAskCard == "AlwaysAsked" \notin seen
NoAgentDecidedAllow == "AgentDecided" \notin seen
NoRecheckRefusal == "RecheckRefused" \notin seen
NoTimeout == "TimedOut" \notin seen
====

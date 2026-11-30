---- MODULE ApprovalPolicy ----
(* One agent session under an approval policy (docs/architecture/approval-policy.md).
   The server holds the policy and a version that increases on every change.
   The machine holds a view of the policy that a subscription pushes to it.
   A push can arrive late or be lost, and the subscription can disconnect.
   The policy changes once, one field at a time, so the machine view is a
   version number: 0 (none), the first policy, or the current one.
   The agent sends one tool request at a time. The machine decides it, or
   opens a card when the decision is "ask". People answer a card from the
   web or by typing into the agent's terminal. The session can stop and
   resume. Every team-enforced level is a floor that the machine owner can
   only tighten.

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
  FloorFirst,         \* the team floor bounds the machine owner's level
  HookFirst,          \* the Swarm deny and never check runs before the agent's own judgment
  OpaqueDeny,         \* an opaque call is denied when a relevant deny rule exists
  RoleCheck,          \* only the session owner answers; typing into the terminal cannot answer
  OneCardPerRequest,  \* a repeated delivery of the same request joins its open card
  NoProviderMemory,   \* "remember" saves a Swarm rule, never a provider-native allow
  UnattendedTimeout,  \* an unattended ask is declined when the timeout expires
  StopLooseRuns,      \* a run with no approval channel is stopped when its launch rule fails
  Track,              \* record reached events for the reachability configuration
  MaxVersion          \* model bound: last policy version (1 or 2)

ASSUME MaxVersion \in {1, 2}

Levels == {"always_allow", "agent_decides", "always_ask", "never"}
Kinds == {"plain", "denied", "opaque"}
Floors == {"none", "agent_decides", "always_ask", "never"}

VARIABLES
  level,     \* server: the candidate level (machine owner, user, team default or default)
  floor,     \* server: the team-enforced level for the action ("none" if not enforced)
  deny,      \* server: a deny rule matches the denied kind and is relevant to opaque calls
  ver,       \* server: policy_version
  first,     \* the policy at version 1 (what a stale view or a stored level holds)
  view,      \* machine: the version the subscription delivered (0 = none)
  push,      \* channel: a push of the current version is in flight
  conn,      \* machine: the subscription is connected
  ungated,   \* the run has no approval channel (L4): its tool calls never reach Swarm
  attended,  \* launch flag: FALSE for scheduled, workflow, anchor and unattended spawns
  run,       \* agent process: "live" or "stopped"
  resumed,   \* the process was resumed at least once
  bypass,    \* the agent runs in a mode that skips the decision
  pmem,      \* the provider remembers an allow and stops asking
  rst,       \* request: "idle", "pending" or "asked"
  kind,      \* request kind
  safe,      \* the agent's own judgment of the request
  err,       \* the lookup for this request fails (error, unknown thread, auth)
  cards,     \* cards for this request
  answered,  \* answers accepted for this request
  applied,   \* answers the agent received for this request
  bad,       \* names of the rules that an outcome broke
  seen       \* reached events (Track only)

vars == <<level, floor, deny, ver, first, view, push, conn, ungated, attended, run, resumed,
          bypass, pmem, rst, kind, safe, err, cards, answered, applied, bad, seen>>

Server == [lv |-> level, floor |-> floor, deny |-> deny]

Rank(l) == CASE l = "always_allow" -> 0 [] l = "agent_decides" -> 1
             [] l = "always_ask" -> 2 [] l = "never" -> 3 [] OTHER -> 0
Stricter(a, b) == IF Rank(b) > Rank(a) THEN b ELSE a

Level(p, bounded) ==
  IF ~bounded \/ p.floor = "none" THEN p.lv ELSE Stricter(p.lv, p.floor)

Eval(p, k, s, bounded, hook, opq) ==
  LET lv == Level(p, bounded) IN
  IF ~hook /\ lv = "agent_decides" /\ s THEN "allow"
  ELSE IF k = "denied" /\ p.deny THEN "deny"
  ELSE IF k = "opaque" /\ p.deny /\ opq THEN "deny"
  ELSE IF lv = "never" THEN "deny"
  ELSE IF lv = "always_ask" THEN "ask"
  ELSE IF lv = "always_allow" THEN "allow"
  ELSE IF s THEN "allow"
  ELSE "ask"

Truth == Eval(Server, kind, safe, TRUE, TRUE, TRUE)
Live == Eval(Server, kind, safe, FloorFirst, HookFirst, OpaqueDeny)

Effective(p) == Level(p, FloorFirst)

FloorOnly ==
  CASE floor = "never" -> "deny"
    [] floor = "always_ask" -> "ask"
    [] floor = "agent_decides" -> IF safe THEN "allow" ELSE "ask"
    [] OTHER -> "allow"

Source ==
  IF resumed /\ ~NoSnapshot THEN [Server EXCEPT !.lv = first.lv]
  ELSE IF LiveLookup THEN Server
  ELSE IF view = ver THEN Server
  ELSE first

Broken(how) ==
  { r \in {"DenylistNeverAllowed", "TeamFloorHolds", "OpaqueDenied", "AllowMatchesLivePolicy", "ErrorAlwaysDenies"} :
      \/ r = "DenylistNeverAllowed" /\ kind = "denied" /\ deny
      \/ r = "TeamFloorHolds" /\ (FloorOnly = "deny" \/ (how = "auto" /\ FloorOnly = "ask"))
      \/ r = "OpaqueDenied" /\ kind = "opaque" /\ deny
      \/ r = "AllowMatchesLivePolicy" /\ (Truth = "deny" \/ (how = "auto" /\ Truth = "ask"))
      \/ r = "ErrorAlwaysDenies" /\ err }

LaunchOk(p) == Level(p, TRUE) \in {"always_allow", "agent_decides"} /\ ~p.deny

LaunchBypass(lv) == ~IsolatedLaunch /\ lv = "always_allow"

Init ==
  /\ level \in Levels
  /\ floor \in Floors
  /\ deny \in BOOLEAN
  /\ ver = 1
  /\ first = Server
  /\ view = 1
  /\ push = FALSE
  /\ conn = TRUE
  /\ ungated \in BOOLEAN
  /\ ungated => LaunchOk(Server)
  /\ attended \in BOOLEAN
  /\ run = "live"
  /\ resumed = FALSE
  /\ bypass = LaunchBypass(Effective(Server))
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

Finish ==
  /\ rst' = "idle" /\ kind' = "plain" /\ safe' = FALSE /\ err' = FALSE
  /\ cards' = 0 /\ answered' = 0 /\ applied' = 0

ReqVars == <<rst, kind, safe, err, cards, answered, applied>>
MachVars == <<view, push, conn>>
RunVars == <<ungated, attended, run, resumed, bypass, pmem>>
PolVars == <<level, floor, deny, ver, first>>

Change(l, f, d) ==
  /\ ver < MaxVersion
  /\ level' = l /\ floor' = f /\ deny' = d
  /\ ver' = ver + 1 /\ push' = TRUE
  /\ UNCHANGED <<first, view, conn, RunVars, ReqVars, bad, seen>>

SetLevel(l) == l # level /\ Change(l, floor, deny)
SetFloor(f) == f # floor /\ Change(level, f, deny)
FlipDeny == Change(level, floor, ~deny)

Deliver ==
  /\ push /\ conn
  /\ view' = ver /\ push' = FALSE
  /\ UNCHANGED <<conn, PolVars, RunVars, ReqVars, bad, seen>>

DropPush ==
  /\ push
  /\ push' = FALSE
  /\ UNCHANGED <<view, conn, PolVars, RunVars, ReqVars, bad, seen>>

Disconnect ==
  /\ conn
  /\ conn' = FALSE
  /\ UNCHANGED <<view, push, PolVars, RunVars, ReqVars, bad, seen>>

Reconnect ==
  /\ ~conn
  /\ conn' = TRUE /\ view' = ver /\ push' = FALSE
  /\ UNCHANGED <<PolVars, RunVars, ReqVars, bad, seen>>

SwitchMode ==
  /\ ~IsolatedLaunch /\ run = "live" /\ ~bypass
  /\ bypass' = TRUE
  /\ UNCHANGED <<PolVars, MachVars, ungated, attended, run, resumed, pmem, ReqVars, bad, seen>>

Issue(k, s, e) ==
  /\ run = "live" /\ rst = "idle" /\ ~ungated
  /\ IF bypass \/ (pmem /\ k = "plain")
       THEN /\ bad' = bad \cup Broken("auto")
            /\ UNCHANGED ReqVars
       ELSE /\ rst' = "pending" /\ kind' = k /\ safe' = s /\ err' = e
            /\ UNCHANGED <<cards, answered, applied, bad>>
  /\ UNCHANGED <<PolVars, MachVars, RunVars, seen>>

Decide ==
  /\ rst = "pending" /\ run = "live"
  /\ LET out ==
           IF err \/ ~conn \/ (~LiveLookup /\ view = 0)
             THEN IF FailClosed THEN "deny" ELSE "ask"
           ELSE Eval(Source, kind, safe, FloorFirst, HookFirst, OpaqueDeny)
     IN IF out = "ask"
          THEN /\ rst' = "asked" /\ cards' = 1
               /\ Mark(IF Effective(Server) = "always_ask" /\ ~err THEN {"AlwaysAsked"} ELSE {})
               /\ UNCHANGED <<kind, safe, err, answered, applied, bad>>
          ELSE /\ Finish
               /\ bad' = IF out = "allow" THEN bad \cup Broken("auto") ELSE bad
               /\ Mark(IF out = "allow" /\ Effective(Server) = "agent_decides" /\ ~err THEN {"AgentDecided"} ELSE {})
  /\ UNCHANGED <<PolVars, MachVars, RunVars>>

RepeatDelivery ==
  /\ rst = "asked" /\ cards = 1 /\ ~OneCardPerRequest
  /\ cards' = 2
  /\ UNCHANGED <<PolVars, MachVars, RunVars, rst, kind, safe, err, answered, applied, bad, seen>>

Flags(allowIt, who) ==
  bad \cup (IF allowIt THEN Broken("answer") ELSE {})
      \cup (IF allowIt /\ who # "owner" THEN {"OnlyOwnerAllows"} ELSE {})
      \cup (IF applied + 1 > 1 THEN {"AppliedAtMostOnce"} ELSE {})

Answer(who, allowIt, remember) ==
  /\ rst = "asked" /\ run = "live" /\ applied < 2
  /\ who # "owner" => ~RoleCheck
  /\ LET grant == allowIt /\ (who = "typist" \/ ~ServerRecheck \/ Live # "deny")
     IN /\ bad' = Flags(grant, who)
        /\ pmem' = (pmem \/ (grant /\ remember /\ ~NoProviderMemory))
        /\ Mark(IF allowIt /\ ~grant THEN {"RecheckRefused"} ELSE {})
  /\ IF who = "typist"
       THEN /\ applied' = applied + 1
            /\ UNCHANGED <<rst, kind, safe, err, cards, answered>>
       ELSE /\ answered < cards
            /\ IF answered + 1 = cards
                 THEN Finish
                 ELSE /\ answered' = answered + 1 /\ applied' = applied + 1
                      /\ UNCHANGED <<rst, kind, safe, err, cards>>
  /\ UNCHANGED <<PolVars, MachVars, ungated, attended, run, resumed, bypass>>

Decline(event) ==
  /\ Finish
  /\ bad' = Flags(FALSE, "owner")
  /\ Mark(event)
  /\ UNCHANGED <<PolVars, MachVars, RunVars>>

Recheck ==
  /\ rst = "asked" /\ run = "live" /\ answered < cards
  /\ Live = "deny"
  /\ Decline({"Rechecked"})

Timeout ==
  /\ rst = "asked" /\ ~attended /\ UnattendedTimeout /\ answered < cards
  /\ Decline({"TimedOut"})

Stop ==
  /\ run = "live"
  /\ run' = "stopped"
  /\ IF rst = "idle" THEN UNCHANGED ReqVars ELSE Finish
  /\ UNCHANGED <<PolVars, MachVars, ungated, attended, resumed, bypass, pmem, bad, seen>>

StopLoose ==
  /\ StopLooseRuns /\ ungated /\ run = "live" /\ ~LaunchOk(Server)
  /\ run' = "stopped"
  /\ Mark({"StoppedLoose"})
  /\ UNCHANGED <<PolVars, MachVars, ungated, attended, resumed, bypass, pmem, ReqVars, bad>>

Resume ==
  /\ run = "stopped"
  /\ ungated => LaunchOk(Server)
  /\ run' = "live" /\ resumed' = TRUE
  /\ view' = IF LiveLookup THEN 0 ELSE ver
  /\ push' = FALSE
  /\ bypass' = LaunchBypass(IF NoSnapshot THEN Effective(Server) ELSE first.lv)
  /\ UNCHANGED <<PolVars, conn, ungated, attended, pmem, ReqVars, bad, seen>>

Next ==
  \/ \E l \in Levels : SetLevel(l)
  \/ \E f \in Floors : SetFloor(f)
  \/ FlipDeny
  \/ Deliver \/ DropPush \/ Disconnect \/ Reconnect \/ SwitchMode
  \/ \E k \in Kinds, s \in BOOLEAN : Issue(k, s, FALSE)
  \/ Issue("plain", FALSE, TRUE)
  \/ Decide \/ RepeatDelivery \/ Recheck \/ Timeout \/ Stop \/ StopLoose \/ Resume
  \/ Answer("owner", TRUE, TRUE) \/ Answer("owner", TRUE, FALSE) \/ Answer("owner", FALSE, FALSE)
  \/ \E w \in {"mate", "typist"}, a \in BOOLEAN : Answer(w, a, FALSE)

Spec == Init /\ [][Next]_vars

OwnerAnswers == \E a, r \in BOOLEAN : Answer("owner", a, r)

FairSpec ==
  /\ Spec
  /\ WF_vars(Decide)
  /\ WF_vars(Timeout)
  /\ WF_vars(Recheck)
  /\ WF_vars(StopLoose)
  /\ WF_vars(attended /\ OwnerAnswers)

DenylistNeverAllowed == "DenylistNeverAllowed" \notin bad
TeamFloorHolds == "TeamFloorHolds" \notin bad
OpaqueDenied == "OpaqueDenied" \notin bad
AllowMatchesLivePolicy == "AllowMatchesLivePolicy" \notin bad
ErrorAlwaysDenies == "ErrorAlwaysDenies" \notin bad
OnlyOwnerAllows == "OnlyOwnerAllows" \notin bad
AppliedAtMostOnce == "AppliedAtMostOnce" \notin bad

AskSettles == (rst = "asked") ~> (rst # "asked")

LooseRunStops == (ungated /\ run = "live" /\ ~LaunchOk(Server)) ~> (run = "stopped")

NoAlwaysAskCard == "AlwaysAsked" \notin seen
NoAgentDecidedAllow == "AgentDecided" \notin seen
NoRecheckRefusal == "RecheckRefused" \notin seen
NoTimeout == "TimedOut" \notin seen
NoRecheckDecline == "Rechecked" \notin seen
NoLooseStop == "StoppedLoose" \notin seen
====

---- MODULE PromptAnswer ----
(* Who answers an agent's prompt, and which prompt the answer reaches.
   ana owns the session. ben can hold the turn baton. The agent opens
   prompts. A routine prompt is for the baton holder, or for the owner
   when nobody holds the baton. An escalation (disk, secrets, deploys,
   spend) is for the owner only.
   An answer names the prompt it is for: the prompt id and the run epoch
   (`expected`), where `epoch` stands for `(boot, run, fencing_token)`.
   The server accepts one answer for each prompt and checks the sender's role
   at that moment. The machine fetches via `commands.next`, compares the prompt
   again immediately before it gives the answer to the agent (`session.answer`),
   and settles via `commands.result`.
   Prompt ids start again at 1 after the agent restarts in a new epoch.
   The model does not trust the client: any person can send an answer for
   the prompt card that they see. *)
EXTENDS Naturals, FiniteSets

CONSTANTS
  ServerGuard,    \* TRUE: the server accepts an answer only for the open prompt it names, once
  MachineGuard,   \* TRUE: the machine gives an answer to the agent only for the prompt it names
  MachineOnce,    \* TRUE: the machine serializes and records applied commands so a duplicate fetch cannot apply twice
  EpochInGuard,   \* TRUE: the guards compare the run epoch as well as the prompt id
  RoleCheck,      \* TRUE: the server checks the sender's role when it accepts the answer
  OwnerFallback,  \* TRUE: the owner answers a routine prompt when nobody holds the baton
  MaxPrompt,      \* model bound: prompts in one epoch
  MaxEpoch        \* model bound: run epochs

People == {"ana", "ben"}
Owner == "ana"
Classes == {"routine", "escalation"}

VARIABLES
  holder,       \* server: who holds the turn baton (none | ana | ben)
  epoch,        \* machine: (boot, run, fencing_token) of the live agent process
  nextId,       \* agent: the last prompt id it used in this epoch
  aId,          \* agent: the id of its open prompt (0 = none)
  aClass,       \* agent: the class of its open prompt
  sId,          \* server: the prompt on the card (0 = no card yet)
  sClass,       \* server: its class
  sEp,          \* server: its epoch
  sStatus,      \* server: none | open | answered | closed
  rqId,         \* per person: the prompt id of an answer on its way to the server (0 = none)
  rqEp,         \* per person: the epoch that answer names
  cmds,         \* answers the server accepted, waiting for commands.result
  mFetched,     \* machine: commands fetched via commands.next and admitted to apply
  mDup,         \* machine: commands fetched a second time while still in flight (possible only when ~MachineOnce)
  mDone,        \* machine: commands locally executed in this boot, waiting to settle via commands.result
  settled,      \* prompts (id, epoch) that have an accepted answer on the server
  applied,      \* prompts (id, epoch) that the machine applied to the agent
  twice,        \* the server accepted a second answer for one prompt
  appliedTwice, \* the machine applied an answer to the same prompt more than once
  later,        \* an answer reached a prompt that it did not name
  nonOwner,     \* someone other than the owner answered an escalation
  notAllowed    \* the server accepted an answer from a person not allowed to answer

vars == <<holder, epoch, nextId, aId, aClass, sId, sClass, sEp, sStatus,
          rqId, rqEp, cmds, mFetched, mDup, mDone, settled, applied, twice,
          appliedTwice, later, nonOwner, notAllowed>>

Init ==
  /\ holder = "none" /\ epoch = 1 /\ nextId = 0 /\ aId = 0 /\ aClass = "routine"
  /\ sId = 0 /\ sClass = "routine" /\ sEp = 1 /\ sStatus = "none"
  /\ rqId = [h \in People |-> 0] /\ rqEp = [h \in People |-> 1]
  /\ cmds = {} /\ mFetched = {} /\ mDup = {} /\ mDone = {} /\ settled = {} /\ applied = {}
  /\ twice = FALSE /\ appliedTwice = FALSE /\ later = FALSE /\ nonOwner = FALSE /\ notAllowed = FALSE

\* Who can answer a prompt of class c now.
Allowed(h, c) ==
  IF c = "escalation"
    THEN h = Owner
    ELSE h = holder \/ (OwnerFallback /\ holder = "none" /\ h = Owner)

\* --- The baton ---
Take(h) ==
  /\ holder = "none" /\ holder' = h
  /\ UNCHANGED <<epoch, nextId, aId, aClass, sId, sClass, sEp, sStatus, rqId, rqEp, cmds, mFetched, mDup, mDone, settled, applied, twice, appliedTwice, later, nonOwner, notAllowed>>

\* The holder leaves, or the lease runs out.
Release ==
  /\ holder # "none" /\ holder' = "none"
  /\ UNCHANGED <<epoch, nextId, aId, aClass, sId, sClass, sEp, sStatus, rqId, rqEp, cmds, mFetched, mDup, mDone, settled, applied, twice, appliedTwice, later, nonOwner, notAllowed>>

OwnerTakes ==
  /\ holder = "ben" /\ holder' = Owner
  /\ UNCHANGED <<epoch, nextId, aId, aClass, sId, sClass, sEp, sStatus, rqId, rqEp, cmds, mFetched, mDup, mDone, settled, applied, twice, appliedTwice, later, nonOwner, notAllowed>>

\* --- The agent ---
AgentOpens(c) ==
  /\ aId = 0 /\ nextId < MaxPrompt
  /\ nextId' = nextId + 1 /\ aId' = nextId + 1 /\ aClass' = c
  /\ UNCHANGED <<holder, epoch, sId, sClass, sEp, sStatus, rqId, rqEp, cmds, mFetched, mDup, mDone, settled, applied, twice, appliedTwice, later, nonOwner, notAllowed>>

\* The prompt closes with no answer: the turn stops, or the prompt times out.
AgentCloses ==
  /\ aId # 0 /\ aId' = 0
  /\ UNCHANGED <<holder, epoch, nextId, aClass, sId, sClass, sEp, sStatus, rqId, rqEp, cmds, mFetched, mDup, mDone, settled, applied, twice, appliedTwice, later, nonOwner, notAllowed>>

\* The agent or daemon restarts: a new (boot, run, fencing_token) epoch, no open prompt, ids from 1 again, in-memory pump state cleared.
AgentRestarts ==
  /\ epoch < MaxEpoch
  /\ epoch' = epoch + 1 /\ aId' = 0 /\ nextId' = 0 /\ mFetched' = {} /\ mDup' = {} /\ mDone' = {}
  /\ UNCHANGED <<holder, aClass, sId, sClass, sEp, sStatus, rqId, rqEp, cmds, settled, applied, twice, appliedTwice, later, nonOwner, notAllowed>>

\* --- The server's prompt card follows the machine's events, in order ---
ServerLearns ==
  /\ \/ aId # 0 /\ (sId # aId \/ sEp # epoch)
     \/ aId = 0 /\ sStatus \in {"open", "answered"}
  /\ IF aId # 0
       THEN sId' = aId /\ sClass' = aClass /\ sEp' = epoch /\ sStatus' = "open"
       ELSE sStatus' = "closed" /\ UNCHANGED <<sId, sClass, sEp>>
  /\ UNCHANGED <<holder, epoch, nextId, aId, aClass, rqId, rqEp, cmds, mFetched, mDup, mDone, settled, applied, twice, appliedTwice, later, nonOwner, notAllowed>>

\* --- An answer ---
\* A person presses an answer on the card. The answer names the card's prompt.
Press(h) ==
  /\ sStatus = "open" /\ rqId[h] = 0
  /\ rqId' = [rqId EXCEPT ![h] = sId] /\ rqEp' = [rqEp EXCEPT ![h] = sEp]
  /\ UNCHANGED <<holder, epoch, nextId, aId, aClass, sId, sClass, sEp, sStatus, cmds, mFetched, mDup, mDone, settled, applied, twice, appliedTwice, later, nonOwner, notAllowed>>

NamesTheCard(h) == rqId[h] = sId /\ (EpochInGuard => rqEp[h] = sEp)

ServerTakesAnswer(h) ==
  /\ rqId[h] # 0
  /\ IF /\ ServerGuard => (sStatus = "open" /\ NamesTheCard(h))
        /\ RoleCheck => Allowed(h, sClass)
       THEN /\ cmds' = cmds \cup {[id |-> rqId[h], ep |-> rqEp[h], by |-> h]}
            /\ settled' = settled \cup {<<rqId[h], rqEp[h]>>}
            /\ twice' = (twice \/ <<rqId[h], rqEp[h]>> \in settled)
            /\ notAllowed' = (notAllowed \/ ~Allowed(h, sClass))
            /\ sStatus' = IF sStatus = "open" /\ NamesTheCard(h) THEN "answered" ELSE sStatus
       ELSE UNCHANGED <<cmds, settled, twice, notAllowed, sStatus>>   \* refused: the card shows who answered, or who can answer
  /\ rqId' = [rqId EXCEPT ![h] = 0]
  /\ UNCHANGED <<holder, epoch, nextId, aId, aClass, sId, sClass, sEp, rqEp, mFetched, mDup, mDone, applied, appliedTwice, later, nonOwner>>

NamesTheOpenPrompt(c) == c.id = aId /\ (EpochInGuard => c.ep = epoch)

\* Machine fetches c via commands.next and checks the pre-apply stale guard.
\* Without MachineOnce, a second concurrent fetch of c while c is still in flight
\* and the prompt is still open can also pass the stale guard and race to apply twice.
MachineFetch(c) ==
  /\ c \in cmds
  /\ c \notin mDone
  /\ IF c \notin mFetched
       THEN IF aId # 0 /\ (MachineGuard => NamesTheOpenPrompt(c))
              THEN /\ mFetched' = mFetched \cup {c}
                   /\ UNCHANGED <<mDup, mDone>>
              ELSE /\ mDone' = mDone \cup {c}
                   /\ UNCHANGED <<mFetched, mDup>>   \* stale: refused before session.answer()
       ELSE /\ ~MachineOnce
            /\ c \notin mDup
            /\ aId # 0 /\ (MachineGuard => NamesTheOpenPrompt(c))
            /\ mDup' = mDup \cup {c}
            /\ UNCHANGED <<mFetched, mDone>>
  /\ UNCHANGED <<holder, epoch, nextId, aId, aClass, sId, sClass, sEp, sStatus, rqId, rqEp, cmds, settled, applied, twice, appliedTwice, later, nonOwner, notAllowed>>

\* Machine applies a fetched command to the agent via session.answer(), checking the guard again before writing.
MachineApply(c) ==
  /\ c \in mFetched
  /\ IF aId # 0 /\ (MachineGuard => NamesTheOpenPrompt(c))
       THEN /\ aId' = 0   \* the agent has its answer
            /\ later' = (later \/ c.id # aId \/ c.ep # epoch)
            /\ nonOwner' = (nonOwner \/ (aClass = "escalation" /\ c.by # Owner))
            /\ applied' = applied \cup {<<c.id, c.ep>>}
            /\ appliedTwice' = (appliedTwice \/ <<c.id, c.ep>> \in applied \/ c \in mDup)
       ELSE UNCHANGED <<aId, later, nonOwner, applied, appliedTwice>>   \* closed before write: refused as stale
  /\ mFetched' = mFetched \ {c}
  /\ mDup' = mDup \ {c}
  /\ mDone' = mDone \cup {c}
  /\ UNCHANGED <<holder, epoch, nextId, aClass, sId, sClass, sEp, sStatus, rqId, rqEp, cmds, settled, twice, notAllowed>>

\* Machine settles c on the server via commands.result.
MachineSettle(c) ==
  /\ c \in cmds \cap mDone
  /\ cmds' = cmds \ {c}
  /\ mDone' = mDone \ {c}
  /\ UNCHANGED <<holder, epoch, nextId, aId, aClass, sId, sClass, sEp, sStatus, rqId, rqEp, mFetched, mDup, settled, applied, twice, appliedTwice, later, nonOwner, notAllowed>>

Next ==
  \/ \E h \in People : Take(h) \/ Press(h) \/ ServerTakesAnswer(h)
  \/ Release \/ OwnerTakes
  \/ \E c \in Classes : AgentOpens(c)
  \/ AgentCloses \/ AgentRestarts \/ ServerLearns
  \/ \E h \in People, i \in 1..MaxPrompt, e \in 1..MaxEpoch :
       LET c == [id |-> i, ep |-> e, by |-> h]
       IN MachineFetch(c) \/ MachineApply(c) \/ MachineSettle(c)

Spec == Init /\ [][Next]_vars

\* --- Rules ---
\* At most one answer takes effect for a prompt: the server settles a prompt once.
OneAnswerSettles == ~twice
\* The machine applies an answer to a prompt at most once, even across duplicate fetches.
AppliedAtMostOnce == ~appliedTwice
\* An answer never reaches a prompt that it did not name.
NeverALaterPrompt == ~later
\* An escalation is never answered by someone other than the owner.
EscalationOnlyByOwner == ~nonOwner
\* The server accepts an answer only from a person allowed to answer at that moment.
OnlyAllowedPersonAnswers == ~notAllowed
\* Every open prompt has someone allowed to answer it.
SomeoneCanAnswer == sStatus = "open" => \E h \in People : Allowed(h, sClass)
====

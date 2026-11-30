---- MODULE WorkerPool ----
EXTENDS Naturals, FiniteSets

CONSTANTS SlotCount, JobCount, Limit, QueueMax, MaxCrash, MaxFaults, MaxVer,
          SleepMax, Guard

Slots == 1..SlotCount
Jobs == 1..JobCount
LiveSt == {"starting", "syncing", "ready", "busy", "draining"}
SnapSt == {"syncing", "ready", "busy", "draining"}

VARIABLES sup, inc, pool, slot, phys, js, jslot, jgen, jreq, settled,
          ver, crashes, waking, slept, faults, nextGen, msgs,
          leaked, blamed, failedRecreate, pendingStart, sleepGen

vars == <<sup, inc, pool, slot, phys, js, jslot, jgen, jreq, settled,
          ver, crashes, waking, slept, faults, nextGen, msgs,
          leaked, blamed, failedRecreate, pendingStart, sleepGen>>

ColdSlot == [st |-> "stopped", gen |-> 0, inc |-> 0, acked |-> 0,
             hb |-> "fresh", timer |-> "none"]
DeadWorker == [gen |-> 0, inc |-> 0, alive |-> FALSE, snap |-> 0,
               pushed |-> 0, acked |-> 0, hang |-> "none",
               held |-> {}, creq |-> {}]

Init ==
  /\ sup = "active"
  /\ inc = 1
  /\ pool = "running"
  /\ slot = [s \in Slots |-> ColdSlot]
  /\ phys = [s \in Slots |-> DeadWorker]
  /\ js = [j \in Jobs |-> "idle"]
  /\ jslot = [j \in Jobs |-> 0]
  /\ jgen = [j \in Jobs |-> 0]
  /\ jreq = [j \in Jobs |-> 0]
  /\ settled = [j \in Jobs |-> 0]
  /\ ver = 1
  /\ crashes = 0
  /\ waking = FALSE
  /\ slept = FALSE
  /\ faults = 0
  /\ nextGen = 1
  /\ msgs = {}
  /\ leaked = FALSE
  /\ blamed = FALSE
  /\ failedRecreate = FALSE
  /\ pendingStart = FALSE
  /\ sleepGen = 0

HostSkipsSnapshot == Guard \in {"push", "failclosed"}
WorkerChecksSnapshot == Guard /= "push"

Settle(J) == [j \in Jobs |-> settled[j] + IF j \in J THEN 1 ELSE 0]
Owned(s) == {j \in Jobs : jslot[j] = s /\ js[j] \in {"sent", "cancelling"}}
Capacity(s) == IF Guard = "cancel"
               THEN {j \in Owned(s) : js[j] = "sent"}
               ELSE Owned(s)
Queued == {j \in Jobs : js[j] = "queued"}
Current(s) == phys[s].alive /\ phys[s].gen = slot[s].gen
              /\ phys[s].inc = slot[s].inc
Healthy(s) == Current(s) /\ phys[s].hang = "none"
Dead(p) == [p EXCEPT !.alive = FALSE, !.held = {}, !.creq = {},
                     !.hang = "none"]
CloseOf(s) == <<phys[s].inc, s, phys[s].gen>>
Fresh(g, i) == [gen |-> g, inc |-> i, alive |-> TRUE, snap |-> 0,
                pushed |-> 0, acked |-> 0, hang |-> "none",
                held |-> {}, creq |-> {}]
Starting(g, i) == [ColdSlot EXCEPT !.st = "starting", !.gen = g, !.inc = i]
Unresponsive(s) == ~Healthy(s) \/ (waking /\ slot[s].gen < sleepGen)

PoolStop(m0, supNext) ==
  LET live == {t \in Slots : phys[t].alive}
      open == {k \in Jobs : js[k] \in {"queued", "sent", "cancelling"}}
      waiting == {k \in Jobs : js[k] \in {"queued", "sent"}}
  IN /\ pool' = "stopped"
     /\ sup' = supNext
     /\ slot' = [t \in Slots |-> [slot[t] EXCEPT !.st = "stopped",
                                                 !.timer = "none"]]
     /\ phys' = [t \in Slots |-> IF t \in live THEN Dead(phys[t])
                                                ELSE phys[t]]
     /\ msgs' = m0 \cup {CloseOf(t) : t \in live}
     /\ js' = [k \in Jobs |-> IF k \in open THEN "done" ELSE js[k]]
     /\ settled' = Settle(waiting)

Teardown(s, counted, m0) ==
  LET owned == Owned(s)
      sentJ == {k \in owned : js[k] = "sent"}
      running == pool = "running"
      newCr == IF counted /\ running THEN crashes + 1 ELSE crashes
      fault == counted /\ running /\ newCr >= MaxCrash
      kill == phys[s].alive
      ns == [slot[s] EXCEPT
               !.st = IF running THEN "restarting" ELSE "stopped",
               !.timer = IF ~running THEN "none"
                         ELSE IF counted THEN "early" ELSE "due",
               !.hb = "fresh"]
      slots2 == [slot EXCEPT ![s] = ns]
  IN /\ blamed' = (blamed \/ (counted /\ Healthy(s)))
     /\ crashes' = newCr
     /\ IF fault
        THEN PoolStop(m0, "cooldown")
        ELSE /\ slot' = slots2
             /\ phys' = IF kill THEN [phys EXCEPT ![s] = Dead(phys[s])]
                                ELSE phys
             /\ msgs' = IF kill THEN m0 \cup {CloseOf(s)} ELSE m0
             /\ js' = [k \in Jobs |-> IF k \in owned THEN "done" ELSE js[k]]
             /\ settled' = Settle(sentJ)
             /\ pool' = IF pool = "draining"
                           /\ \A t \in Slots : slots2[t].st = "stopped"
                        THEN "stopped" ELSE pool
             /\ UNCHANGED sup

TeardownKeeps ==
  UNCHANGED <<inc, jslot, jgen, jreq, ver, waking, slept, faults, nextGen,
              leaked, failedRecreate, pendingStart, sleepGen>>

Release(s, j, p1) ==
  LET rest == Owned(s) \ {j}
      stops == slot[s].st = "draining" /\ rest = {}
               /\ ~(Guard = "drainack" /\ js[j] = "cancelling")
      ns == [slot[s] EXCEPT
               !.st = IF stops THEN "stopped"
                      ELSE IF slot[s].st = "draining" THEN "draining"
                      ELSE IF rest = {} THEN "ready" ELSE "busy"]
      slots2 == [slot EXCEPT ![s] = ns]
  IN /\ slot' = slots2
     /\ phys' = [phys EXCEPT ![s] = IF stops /\ p1.alive THEN Dead(p1)
                                                     ELSE p1]
     /\ msgs' = IF stops /\ p1.alive
                THEN msgs \cup {<<p1.inc, s, p1.gen>>} ELSE msgs
     /\ pool' = IF pool = "draining"
                   /\ \A t \in Slots : slots2[t].st = "stopped"
                THEN "stopped" ELSE pool

Submit(j) ==
  /\ js[j] = "idle"
  /\ \A k \in Jobs : k < j => js[k] /= "idle"
  /\ IF sup = "active" /\ pool = "running" /\ Cardinality(Queued) < QueueMax
     THEN /\ js' = [js EXCEPT ![j] = "queued"]
          /\ jreq' = [jreq EXCEPT ![j] = ver]
          /\ UNCHANGED settled
     ELSE /\ js' = [js EXCEPT ![j] = "done"]
          /\ settled' = Settle({j})
          /\ UNCHANGED jreq
  /\ UNCHANGED <<sup, inc, pool, slot, phys, jslot, jgen, ver, crashes,
                 waking, slept, faults, nextGen, msgs, leaked, blamed,
                 failedRecreate, pendingStart, sleepGen>>

Spawn(s) ==
  /\ sup = "active" /\ pool = "running"
  /\ slot[s].st = "stopped"
  /\ \A t \in Slots : t < s => slot[t].st /= "stopped"
  /\ \A t \in Slots : slot[t].st \notin {"starting", "syncing"}
  /\ Queued /= {}
  /\ slot' = [slot EXCEPT ![s] = Starting(nextGen, inc)]
  /\ phys' = [phys EXCEPT ![s] = Fresh(nextGen, inc)]
  /\ nextGen' = nextGen + 1
  /\ UNCHANGED <<sup, inc, pool, js, jslot, jgen, jreq, settled, ver,
                 crashes, waking, slept, faults, msgs, leaked, blamed,
                 failedRecreate, pendingStart, sleepGen>>

WorkerReady(s) ==
  /\ Healthy(s)
  /\ slot[s].st = "starting"
  /\ IF HostSkipsSnapshot
     THEN /\ slot' = [slot EXCEPT ![s].st = "ready"]
          /\ UNCHANGED phys
     ELSE /\ slot' = [slot EXCEPT ![s].st = "syncing"]
          /\ phys' = [phys EXCEPT ![s].pushed = ver]
  /\ UNCHANGED <<sup, inc, pool, js, jslot, jgen, jreq, settled, ver,
                 crashes, waking, slept, faults, nextGen, msgs, leaked,
                 blamed, failedRecreate, pendingStart, sleepGen>>

WorkerAck(s) ==
  LET p == phys[s] IN
  /\ p.alive /\ p.hang = "none"
  /\ p.acked < p.pushed
  /\ phys' = [phys EXCEPT ![s].snap = p.pushed, ![s].acked = p.pushed]
  /\ IF Current(s) /\ slot[s].st \in SnapSt
     THEN slot' = [slot EXCEPT
                     ![s].acked = p.pushed,
                     ![s].st = IF slot[s].st = "syncing" /\ p.pushed >= ver
                               THEN "ready" ELSE slot[s].st]
     ELSE UNCHANGED slot
  /\ UNCHANGED <<sup, inc, pool, js, jslot, jgen, jreq, settled, ver,
                 crashes, waking, slept, faults, nextGen, msgs, leaked,
                 blamed, failedRecreate, pendingStart, sleepGen>>

Refresh ==
  /\ ver < MaxVer
  /\ ver' = ver + 1
  /\ phys' = [s \in Slots |->
       IF ~HostSkipsSnapshot /\ Current(s) /\ slot[s].st \in SnapSt
       THEN [phys[s] EXCEPT !.pushed = ver + 1]
       ELSE phys[s]]
  /\ UNCHANGED <<sup, inc, pool, slot, js, jslot, jgen, jreq, settled,
                 crashes, waking, slept, faults, nextGen, msgs, leaked,
                 blamed, failedRecreate, pendingStart, sleepGen>>

Dispatch(s, j) ==
  /\ sup = "active" /\ pool = "running"
  /\ slot[s].st \in {"ready", "busy"}
  /\ js[j] = "queued"
  /\ Cardinality(Capacity(s)) < Limit
  /\ HostSkipsSnapshot \/ slot[s].acked >= jreq[j]
  /\ js' = [js EXCEPT ![j] = "sent"]
  /\ jslot' = [jslot EXCEPT ![j] = s]
  /\ jgen' = [jgen EXCEPT ![j] = slot[s].gen]
  /\ slot' = [slot EXCEPT ![s].st = "busy"]
  /\ phys' = IF phys[s].alive
             THEN [phys EXCEPT ![s].held = @ \cup {j},
                               ![s].snap = phys[s].pushed]
             ELSE phys
  /\ UNCHANGED <<sup, inc, pool, jreq, settled, ver, crashes, waking, slept,
                 faults, nextGen, msgs, leaked, blamed, failedRecreate,
                 pendingStart, sleepGen>>

WorkerFinish(s, j) ==
  LET p == phys[s]
      redacted == p.snap >= jreq[j]
      p1 == [p EXCEPT !.held = @ \ {j}]
      mine == js[j] = "sent" /\ jslot[j] = s /\ jgen[j] = p.gen
  IN
  /\ p.alive /\ p.hang = "none"
  /\ j \in p.held
  /\ leaked' = (leaked \/ (~redacted /\ ~WorkerChecksSnapshot))
  /\ IF mine
     THEN /\ js' = [js EXCEPT ![j] = "done"]
          /\ settled' = Settle({j})
          /\ Release(s, j, p1)
     ELSE /\ phys' = [phys EXCEPT ![s] = p1]
          /\ UNCHANGED <<js, settled, slot, msgs, pool>>
  /\ UNCHANGED <<sup, inc, jslot, jgen, jreq, ver, crashes, waking, slept,
                 faults, nextGen, blamed, failedRecreate, pendingStart, sleepGen>>

WorkerAbort(s, j) ==
  /\ phys[s].alive /\ phys[s].hang = "none"
  /\ j \in phys[s].held \cap phys[s].creq
  /\ phys' = [phys EXCEPT ![s].held = @ \ {j}]
  /\ UNCHANGED <<sup, inc, pool, slot, js, jslot, jgen, jreq, settled, ver,
                 crashes, waking, slept, faults, nextGen, msgs, leaked,
                 blamed, failedRecreate, pendingStart, sleepGen>>

WorkerCancelAck(s, j) ==
  LET p == phys[s]
      p1 == [p EXCEPT !.creq = @ \ {j}]
      mine == js[j] = "cancelling" /\ jslot[j] = s /\ jgen[j] = p.gen
  IN
  /\ p.alive /\ p.hang = "none"
  /\ j \in p.creq \ p.held
  /\ IF mine
     THEN /\ js' = [js EXCEPT ![j] = "done"]
          /\ Release(s, j, p1)
     ELSE /\ phys' = [phys EXCEPT ![s] = p1]
          /\ UNCHANGED <<js, slot, msgs, pool>>
  /\ UNCHANGED <<sup, inc, jslot, jgen, jreq, settled, ver, crashes, waking,
                 slept, faults, nextGen, leaked, blamed, failedRecreate,
                 pendingStart, sleepGen>>

Cancel(j) ==
  /\ js[j] \in {"queued", "sent"}
  /\ settled' = Settle({j})
  /\ IF js[j] = "queued"
     THEN /\ js' = [js EXCEPT ![j] = "done"]
          /\ UNCHANGED phys
     ELSE /\ js' = [js EXCEPT ![j] = "cancelling"]
          /\ phys' = IF phys[jslot[j]].alive /\ phys[jslot[j]].gen = jgen[j]
                     THEN [phys EXCEPT ![jslot[j]].creq = @ \cup {j}]
                     ELSE phys
  /\ UNCHANGED <<sup, inc, pool, slot, jslot, jgen, jreq, ver, crashes,
                 waking, slept, faults, nextGen, msgs, leaked, blamed,
                 failedRecreate, pendingStart, sleepGen>>

QueuedDeadline(j) ==
  /\ js[j] = "queued"
  /\ js' = [js EXCEPT ![j] = "done"]
  /\ settled' = Settle({j})
  /\ UNCHANGED <<sup, inc, pool, slot, phys, jslot, jgen, jreq, ver,
                 crashes, waking, slept, faults, nextGen, msgs, leaked,
                 blamed, failedRecreate, pendingStart, sleepGen>>

SentDeadline(j) ==
  LET s == jslot[j] IN
  /\ Guard /= "deadline"
  /\ js[j] = "sent"
  /\ Unresponsive(s)
  /\ Teardown(s, ~waking, msgs)
  /\ TeardownKeeps

ConfirmTimeout(j) ==
  LET s == jslot[j] IN
  /\ Guard /= "confirm"
  /\ js[j] = "cancelling"
  /\ Unresponsive(s)
  /\ Teardown(s, ~waking, msgs)
  /\ TeardownKeeps

ReadyTimeout(s) ==
  /\ sup = "active"
  /\ slot[s].st \in {"starting", "syncing"}
  /\ Unresponsive(s)
  /\ Teardown(s, ~waking, msgs)
  /\ TeardownKeeps

Expire(s) ==
  /\ slot[s].st \in LiveSt
  /\ Current(s) /\ phys[s].hang = "sync"
  /\ slot[s].hb = "fresh"
  /\ slot' = [slot EXCEPT ![s].hb = "expired"]
  /\ UNCHANGED <<sup, inc, pool, phys, js, jslot, jgen, jreq, settled, ver,
                 crashes, waking, slept, faults, nextGen, msgs, leaked,
                 blamed, failedRecreate, pendingStart, sleepGen>>

HeartbeatArrives(s) ==
  /\ slot[s].st \in LiveSt
  /\ Current(s) /\ phys[s].hang /= "sync"
  /\ slot[s].hb = "expired"
  /\ slot' = [slot EXCEPT ![s].hb = "fresh"]
  /\ UNCHANGED <<sup, inc, pool, phys, js, jslot, jgen, jreq, settled, ver,
                 crashes, waking, slept, faults, nextGen, msgs, leaked,
                 blamed, failedRecreate, pendingStart, sleepGen>>

Sweep(s) ==
  /\ sup = "active"
  /\ slot[s].st \in LiveSt
  /\ slot[s].hb = "expired"
  /\ ~waking
  /\ Teardown(s, TRUE, msgs)
  /\ TeardownKeeps

Sleep ==
  /\ SleepMax > 0
  /\ ~slept
  /\ slept' = TRUE
  /\ waking' = TRUE
  /\ sleepGen' = nextGen
  /\ slot' = [s \in Slots |-> IF slot[s].st \in LiveSt
                              THEN [slot[s] EXCEPT !.hb = "expired"]
                              ELSE slot[s]]
  /\ UNCHANGED <<sup, inc, pool, phys, js, jslot, jgen, jreq, settled, ver,
                 crashes, faults, nextGen, msgs, leaked, blamed,
                 failedRecreate, pendingStart>>

WakeRefresh ==
  /\ waking
  /\ waking' = FALSE
  /\ slot' = IF Guard = "wake" THEN slot
             ELSE [s \in Slots |-> [slot[s] EXCEPT !.hb = "fresh"]]
  /\ UNCHANGED <<sup, inc, pool, phys, js, jslot, jgen, jreq, settled, ver,
                 crashes, slept, faults, nextGen, msgs, leaked, blamed,
                 failedRecreate, pendingStart, sleepGen>>

WorkerDies(s) ==
  /\ faults < MaxFaults
  /\ phys[s].alive
  /\ faults' = faults + 1
  /\ phys' = [phys EXCEPT ![s] = Dead(phys[s])]
  /\ msgs' = msgs \cup {CloseOf(s)}
  /\ UNCHANGED <<sup, inc, pool, slot, js, jslot, jgen, jreq, settled, ver,
                 crashes, waking, slept, nextGen, leaked, blamed,
                 failedRecreate, pendingStart, sleepGen>>

WorkerHangs(s, kind) ==
  /\ faults < MaxFaults
  /\ phys[s].alive /\ phys[s].hang = "none"
  /\ faults' = faults + 1
  /\ phys' = [phys EXCEPT ![s].hang = kind]
  /\ UNCHANGED <<sup, inc, pool, slot, js, jslot, jgen, jreq, settled, ver,
                 crashes, waking, slept, nextGen, msgs, leaked, blamed,
                 failedRecreate, pendingStart, sleepGen>>

Fenced(m) ==
  LET s == m[2] IN
  /\ sup = "active"
  /\ slot[s].st \in LiveSt
  /\ (Guard = "gen" \/ m[3] = slot[s].gen)
  /\ (Guard \in {"gen", "incarnation"} \/ m[1] = slot[s].inc)

DeliverClose(m) ==
  /\ m \in msgs
  /\ IF Fenced(m)
     THEN Teardown(m[2], ~waking, msgs \ {m})
     ELSE /\ msgs' = msgs \ {m}
          /\ UNCHANGED <<sup, pool, slot, phys, js, settled, crashes, blamed>>
  /\ TeardownKeeps

RestartEarly(s) ==
  /\ pool = "running" /\ slot[s].st = "restarting"
  /\ slot[s].timer = "early"
  /\ slot' = [slot EXCEPT ![s].timer = IF Guard = "timer" THEN "none"
                                                         ELSE "due"]
  /\ UNCHANGED <<sup, inc, pool, phys, js, jslot, jgen, jreq, settled, ver,
                 crashes, waking, slept, faults, nextGen, msgs, leaked,
                 blamed, failedRecreate, pendingStart, sleepGen>>

RestartDue(s) ==
  /\ sup = "active" /\ pool = "running"
  /\ slot[s].st = "restarting" /\ slot[s].timer = "due"
  /\ IF Queued /= {}
     THEN /\ slot' = [slot EXCEPT ![s] = Starting(nextGen, inc)]
          /\ phys' = [phys EXCEPT ![s] = Fresh(nextGen, inc)]
          /\ nextGen' = nextGen + 1
     ELSE /\ slot' = [slot EXCEPT ![s].st = "stopped", ![s].timer = "none"]
          /\ UNCHANGED <<phys, nextGen>>
  /\ UNCHANGED <<sup, inc, pool, js, jslot, jgen, jreq, settled, ver,
                 crashes, waking, slept, faults, msgs, leaked, blamed,
                 failedRecreate, pendingStart, sleepGen>>

Drain ==
  LET keeps(s) == Owned(s) /= {}
      ws == [s \in Slots |->
               IF keeps(s) THEN [slot[s] EXCEPT !.st = "draining",
                                                !.timer = "none"]
               ELSE [slot[s] EXCEPT !.st = "stopped", !.timer = "none"]]
      killed == {s \in Slots : ~keeps(s) /\ phys[s].alive}
  IN
  /\ sup = "active" /\ pool = "running"
  /\ pool' = IF \A s \in Slots : ws[s].st = "stopped" THEN "stopped"
             ELSE "draining"
  /\ slot' = ws
  /\ phys' = [s \in Slots |-> IF s \in killed THEN Dead(phys[s])
                                              ELSE phys[s]]
  /\ msgs' = msgs \cup {CloseOf(s) : s \in killed}
  /\ js' = [j \in Jobs |-> IF js[j] = "queued" THEN "done" ELSE js[j]]
  /\ settled' = Settle(Queued)
  /\ UNCHANGED <<sup, inc, jslot, jgen, jreq, ver, crashes, waking, slept,
                 faults, nextGen, leaked, blamed, failedRecreate,
                 pendingStart, sleepGen>>

Close ==
  /\ sup /= "closed"
  /\ PoolStop(msgs, "closed")
  /\ UNCHANGED <<inc, jslot, jgen, jreq, ver, crashes, waking, slept, faults,
                 nextGen, leaked, blamed, failedRecreate, pendingStart, sleepGen>>

CooldownDue ==
  /\ sup = "cooldown"
  /\ sup' = "recreating"
  /\ inc' = inc + 1
  /\ pendingStart' = TRUE
  /\ UNCHANGED <<pool, slot, phys, js, jslot, jgen, jreq, settled, ver,
                 crashes, waking, slept, faults, nextGen, msgs, leaked,
                 blamed, failedRecreate, sleepGen>>

RecreateOk ==
  LET g == IF Guard = "incarnation" THEN 1 ELSE nextGen IN
  /\ pendingStart
  /\ pendingStart' = FALSE
  /\ IF sup = "recreating"
     THEN /\ sup' = "active"
          /\ pool' = "running"
          /\ crashes' = 0
          /\ slot' = [s \in Slots |-> IF s = 1 THEN Starting(g, inc)
                                               ELSE ColdSlot]
          /\ phys' = [phys EXCEPT ![1] = Fresh(g, inc)]
          /\ nextGen' = g + 1
     ELSE /\ phys' = IF Guard = "spawn"
                     THEN [phys EXCEPT ![1] = Fresh(g, inc)]
                     ELSE phys
          /\ UNCHANGED <<sup, pool, crashes, slot, nextGen>>
  /\ UNCHANGED <<inc, js, jslot, jgen, jreq, settled, ver, waking, slept,
                 faults, msgs, leaked, blamed, failedRecreate, sleepGen>>

RecreateFails ==
  /\ pendingStart /\ sup = "recreating" /\ ~failedRecreate
  /\ pendingStart' = FALSE
  /\ failedRecreate' = TRUE
  /\ sup' = "cooldown"
  /\ UNCHANGED <<inc, pool, slot, phys, js, jslot, jgen, jreq, settled, ver,
                 crashes, waking, slept, faults, nextGen, msgs, leaked,
                 blamed, sleepGen>>

WorkerStep(s) ==
  \/ WorkerReady(s) \/ WorkerAck(s)
  \/ \E j \in Jobs : WorkerFinish(s, j) \/ WorkerAbort(s, j)
                     \/ WorkerCancelAck(s, j)

ExecutorStep(s) ==
  \/ Spawn(s) \/ ReadyTimeout(s) \/ Sweep(s) \/ HeartbeatArrives(s)
  \/ Expire(s) \/ RestartEarly(s) \/ RestartDue(s)
  \/ \E j \in Jobs : Dispatch(s, j)

Next ==
  \/ Refresh \/ Sleep \/ WakeRefresh \/ Drain \/ Close
  \/ CooldownDue \/ RecreateOk \/ RecreateFails
  \/ \E m \in msgs : DeliverClose(m)
  \/ \E j \in Jobs : Submit(j) \/ Cancel(j) \/ QueuedDeadline(j)
                     \/ SentDeadline(j) \/ ConfirmTimeout(j)
  \/ \E s \in Slots :
       \/ WorkerStep(s) \/ ExecutorStep(s) \/ WorkerDies(s)
       \/ \E kind \in {"async", "sync"} : WorkerHangs(s, kind)

Fairness ==
  /\ WF_vars(WakeRefresh) /\ WF_vars(CooldownDue)
  /\ WF_vars(RecreateOk \/ RecreateFails)
  /\ WF_vars(\E m \in msgs : DeliverClose(m))
  /\ \A j \in Jobs :
       /\ WF_vars(QueuedDeadline(j)) /\ WF_vars(SentDeadline(j))
       /\ WF_vars(ConfirmTimeout(j))
  /\ \A s \in Slots :
       /\ WF_vars(WorkerStep(s))
       /\ WF_vars(ReadyTimeout(s)) /\ WF_vars(Sweep(s))
       /\ WF_vars(Expire(s)) /\ WF_vars(HeartbeatArrives(s))
       /\ WF_vars(RestartEarly(s)) /\ WF_vars(RestartDue(s))
       /\ WF_vars(\E j \in Jobs : Dispatch(s, j))

Spec == Init /\ [][Next]_vars /\ Fairness

SettledOnce == \A j \in Jobs : settled[j] <= 1

SettlementMatchesState ==
  \A j \in Jobs : (settled[j] = 1) <=> (js[j] \in {"cancelling", "done"})

InflightAtMostLimit ==
  \A s \in Slots : Cardinality(phys[s].held \cup phys[s].creq) <= Limit

NoLeakedWorker ==
  (sup \in {"closed", "cooldown", "recreating"} \/ pool = "stopped")
    => \A s \in Slots : ~phys[s].alive

RedactedOnly == ~leaked

HealthyNeverBlamed == ~blamed

EveryJobSettles ==
  \A j \in Jobs : (js[j] \in {"queued", "sent"}) ~> (settled[j] = 1)

CancelResolves ==
  \A j \in Jobs : (js[j] = "cancelling") ~> (js[j] = "done")

DrainStops == (pool = "draining") ~> (pool = "stopped")

NoSlotStuck ==
  \A s \in Slots :
    (slot[s].st \in {"starting", "syncing", "restarting"})
      ~> (slot[s].st \notin {"starting", "syncing", "restarting"})

Recovers == (sup \in {"cooldown", "recreating"}) ~> (sup \in {"active", "closed"})
====

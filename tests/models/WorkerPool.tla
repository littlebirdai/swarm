---- MODULE WorkerPool ----
EXTENDS Naturals, FiniteSets

CONSTANTS SlotCount, JobCount, Limit, QueueMax, MaxCrash, MaxFaults, MaxVer,
          SleepMax, MaxGrow, MaxConfigure, CursorJob, Guard

Slots == 1..SlotCount
Jobs == 1..JobCount
LiveSt == {"starting", "syncing", "ready", "busy", "draining"}
SnapSt == {"syncing", "ready", "busy"}
StartingSup == {"starting", "recreating"}

VARIABLES sup, inc, pool, slot, phys, js, jslot, jgen, jreq, jpush, settled,
          ver, crashes, waking, slept, sleepGen, faults, nextGen, msgs,
          leaked, blamed, failedRecreate, pending, configures, cursor,
          recycledOpen, grows, strays, goodVer, eVer, eGood, jtrue, vsync

vars == <<sup, inc, pool, slot, phys, js, jslot, jgen, jreq, jpush, settled,
          ver, crashes, waking, slept, sleepGen, faults, nextGen, msgs,
          leaked, blamed, failedRecreate, pending, configures, cursor,
          recycledOpen, grows, strays, goodVer, eVer, eGood, jtrue, vsync>>

ColdSlot == [st |-> "stopped", gen |-> 0, inc |-> 0, acked |-> 0,
             hb |-> "fresh", timer |-> "none"]
DeadWorker == [gen |-> 0, inc |-> 0, alive |-> FALSE, snap |-> 0,
               pushed |-> 0, acked |-> 0, hang |-> "none",
               held |-> {}, creq |-> {}, heavy |-> FALSE]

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
  /\ jpush = [j \in Jobs |-> 0]
  /\ settled = [j \in Jobs |-> 0]
  /\ ver = 1
  /\ crashes = 0
  /\ waking = FALSE
  /\ slept = FALSE
  /\ sleepGen = 0
  /\ faults = 0
  /\ nextGen = 1
  /\ msgs = {}
  /\ leaked = FALSE
  /\ blamed = FALSE
  /\ failedRecreate = FALSE
  /\ pending = {}
  /\ configures = 0
  /\ cursor = 0
  /\ recycledOpen = FALSE
  /\ grows = 0
  /\ strays = 0
  /\ goodVer = 1
  /\ eVer = 1
  /\ eGood = 1
  /\ jtrue = [j \in Jobs |-> 0]
  /\ vsync = FALSE

PushesAtSpawn == Guard /= "push"
PushesOnRefresh == Guard \notin {"push", "refresh"}
ChecksVersionAtDispatch == Guard \notin {"push", "refresh"}
WorkerChecksSnapshot == Guard \notin {"push", "refresh", "nocheck"}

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
                     !.hang = "none", !.heavy = FALSE]
CloseOf(s) == <<phys[s].inc, s, phys[s].gen>>
Fresh(g, i) == [gen |-> g, inc |-> i, alive |-> TRUE, snap |-> 0,
                pushed |-> 0, acked |-> 0, hang |-> "none",
                held |-> {}, creq |-> {}, heavy |-> FALSE]
Starting(g, i) == [ColdSlot EXCEPT !.st = "starting", !.gen = g, !.inc = i]
Unresponsive(s) == ~Healthy(s) \/ (waking /\ slot[s].gen < sleepGen)
Stranded(j) == jreq[j] > eGood
CanRecycle(s) == phys[s].heavy /\ (Guard = "cursor" \/ cursor /= s)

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
     /\ cursor' = 0

Teardown(s, counted, blameable, m0) ==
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
  IN /\ blamed' = (blamed \/ (counted /\ blameable /\ Healthy(s)))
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
             /\ cursor' = IF cursor = s THEN 0 ELSE cursor
             /\ UNCHANGED sup

KeepsForTeardown ==
  UNCHANGED <<inc, jslot, jgen, jreq, jpush, ver, waking, slept, sleepGen,
              nextGen, leaked, failedRecreate, pending, configures,
              recycledOpen, grows, strays, goodVer, eVer, eGood, jtrue, vsync>>

Release(s, j, p1, cur) ==
  LET rest == Owned(s) \ {j}
      running == pool = "running" /\ sup = "active"
      recycle == running /\ rest = {} /\ p1.alive /\ p1.heavy
                 /\ (Guard = "cursor" \/ cur /= s)
      stops == slot[s].st = "draining" /\ rest = {}
               /\ ~(Guard = "drainack" /\ js[j] = "cancelling")
      ns == IF recycle
            THEN IF Queued /= {} THEN Starting(nextGen, inc)
                 ELSE [slot[s] EXCEPT !.st = "stopped"]
            ELSE [slot[s] EXCEPT
                    !.st = IF stops THEN "stopped"
                           ELSE IF slot[s].st = "draining" THEN "draining"
                           ELSE IF rest = {} THEN "ready" ELSE "busy"]
      slots2 == [slot EXCEPT ![s] = ns]
      killed == (recycle \/ stops) /\ p1.alive
  IN /\ slot' = slots2
     /\ phys' = [phys EXCEPT ![s] =
                   IF recycle /\ Queued /= {} THEN Fresh(nextGen, inc)
                   ELSE IF killed THEN Dead(p1) ELSE p1]
     /\ msgs' = IF killed THEN msgs \cup {<<p1.inc, s, p1.gen>>} ELSE msgs
     /\ nextGen' = IF recycle /\ Queued /= {} THEN nextGen + 1 ELSE nextGen
     /\ pool' = IF pool = "draining"
                   /\ \A t \in Slots : slots2[t].st = "stopped"
                THEN "stopped" ELSE pool
     /\ cursor' = IF killed /\ cur = s THEN 0 ELSE cur
     /\ recycledOpen' = (recycledOpen \/ (recycle /\ cur = s))

Submit(j) ==
  /\ js[j] = "idle"
  /\ \A k \in Jobs : k < j => js[k] /= "idle"
  /\ IF sup = "active" /\ pool = "running" /\ Cardinality(Queued) < QueueMax
     THEN /\ js' = [js EXCEPT ![j] = "queued"]
          /\ jreq' = [jreq EXCEPT ![j] = eVer]
          /\ jtrue' = [jtrue EXCEPT ![j] = ver]
          /\ UNCHANGED settled
     ELSE /\ js' = [js EXCEPT ![j] = "done"]
          /\ settled' = Settle({j})
          /\ UNCHANGED <<jreq, jtrue>>
  /\ UNCHANGED <<sup, inc, pool, slot, phys, jslot, jgen, jpush, ver,
                 crashes, waking, slept, sleepGen, faults, nextGen, msgs,
                 leaked, blamed, failedRecreate, pending, configures, cursor,
                 recycledOpen, grows, strays, goodVer, eVer, eGood, vsync>>

Spawn(s) ==
  /\ sup = "active" /\ pool = "running"
  /\ slot[s].st = "stopped"
  /\ \A t \in Slots : t < s => slot[t].st /= "stopped"
  /\ \A t \in Slots : slot[t].st \notin {"starting", "syncing"}
  /\ Queued /= {}
  /\ Guard /= "nospawn"
  /\ slot' = [slot EXCEPT ![s] = Starting(nextGen, inc)]
  /\ phys' = [phys EXCEPT ![s] = Fresh(nextGen, inc)]
  /\ nextGen' = nextGen + 1
  /\ UNCHANGED <<sup, inc, pool, js, jslot, jgen, jreq, jpush, settled, ver,
                 crashes, waking, slept, sleepGen, faults, msgs, leaked,
                 blamed, failedRecreate, pending, configures, cursor,
                 recycledOpen, grows, strays, goodVer, eVer, eGood, jtrue, vsync>>

WorkerReady(s) ==
  /\ Healthy(s)
  /\ slot[s].st = "starting"
  /\ IF PushesAtSpawn
     THEN /\ slot' = [slot EXCEPT ![s].st = "syncing"]
          /\ phys' = [phys EXCEPT ![s].pushed = eGood]
     ELSE /\ slot' = [slot EXCEPT ![s].st = "ready"]
          /\ UNCHANGED phys
  /\ UNCHANGED <<sup, inc, pool, js, jslot, jgen, jreq, jpush, settled, ver,
                 crashes, waking, slept, sleepGen, faults, nextGen, msgs,
                 leaked, blamed, failedRecreate, pending, configures, cursor,
                 recycledOpen, grows, strays, goodVer, eVer, eGood, jtrue, vsync>>

WorkerAck(s) ==
  LET p == phys[s] IN
  /\ p.alive /\ p.hang = "none"
  /\ p.acked < p.pushed
  /\ phys' = [phys EXCEPT ![s].snap = p.pushed, ![s].acked = p.pushed]
  /\ IF Current(s) /\ slot[s].st \in SnapSt
     THEN slot' = [slot EXCEPT
                     ![s].acked = p.pushed,
                     ![s].st = IF slot[s].st = "syncing" THEN "ready"
                               ELSE slot[s].st]
     ELSE UNCHANGED slot
  /\ UNCHANGED <<sup, inc, pool, js, jslot, jgen, jreq, jpush, settled, ver,
                 crashes, waking, slept, sleepGen, faults, nextGen, msgs,
                 leaked, blamed, failedRecreate, pending, configures, cursor,
                 recycledOpen, grows, strays, goodVer, eVer, eGood, jtrue, vsync>>

Refresh ==
  LET delivered == sup = "active" IN
  /\ ver < MaxVer
  /\ ver' = ver + 1
  /\ goodVer' = ver + 1
  /\ eVer' = IF delivered THEN ver + 1 ELSE eVer
  /\ eGood' = IF delivered THEN ver + 1 ELSE eGood
  /\ phys' = [s \in Slots |->
       IF delivered /\ PushesOnRefresh /\ Current(s) /\ slot[s].st \in SnapSt
       THEN [phys[s] EXCEPT !.pushed = ver + 1]
       ELSE phys[s]]
  /\ UNCHANGED <<sup, inc, pool, slot, js, jslot, jgen, jreq, jpush, settled,
                 crashes, waking, slept, sleepGen, faults, nextGen, msgs,
                 leaked, blamed, failedRecreate, pending, configures, cursor,
                 recycledOpen, grows, strays, jtrue, vsync>>

RefreshFails ==
  /\ ver < MaxVer
  /\ ver' = ver + 1
  /\ eVer' = IF sup = "active" THEN ver + 1 ELSE eVer
  /\ UNCHANGED <<sup, inc, pool, slot, phys, js, jslot, jgen, jreq, jpush,
                 settled, crashes, waking, slept, sleepGen, faults, nextGen,
                 msgs, leaked, blamed, failedRecreate, pending, configures,
                 cursor, recycledOpen, grows, strays, goodVer, eGood, jtrue, vsync>>

Dispatch(s, j) ==
  /\ sup = "active" /\ pool = "running"
  /\ slot[s].st \in {"ready", "busy"}
  /\ js[j] = "queued"
  /\ Cardinality(Capacity(s)) < Limit
  /\ ~ChecksVersionAtDispatch \/ slot[s].acked >= jreq[j]
  /\ js' = [js EXCEPT ![j] = "sent"]
  /\ jslot' = [jslot EXCEPT ![j] = s]
  /\ jgen' = [jgen EXCEPT ![j] = slot[s].gen]
  /\ jpush' = [jpush EXCEPT ![j] = phys[s].pushed]
  /\ slot' = [slot EXCEPT ![s].st = "busy"]
  /\ phys' = IF phys[s].alive
             THEN [phys EXCEPT ![s].held = @ \cup {j}]
             ELSE phys
  /\ UNCHANGED <<sup, inc, pool, jreq, settled, ver, crashes, waking, slept,
                 sleepGen, faults, nextGen, msgs, leaked, blamed,
                 failedRecreate, pending, configures, cursor, recycledOpen,
                 grows, strays, goodVer, eVer, eGood, jtrue, vsync>>

WorkerFinish(s, j) ==
  LET p == phys[s]
      refused == p.snap < jreq[j] /\ WorkerChecksSnapshot
      p1 == [p EXCEPT !.held = @ \ {j}]
      mine == js[j] = "sent" /\ jslot[j] = s /\ jgen[j] = p.gen
      cur == IF mine /\ j = CursorJob /\ ~refused THEN s ELSE cursor
  IN
  /\ p.alive /\ p.hang = "none"
  /\ j \in p.held
  /\ p.acked >= jpush[j]
  /\ leaked' = (leaked \/ (p.snap < jtrue[j] /\ ~refused))
  /\ IF mine
     THEN /\ js' = [js EXCEPT ![j] = "done"]
          /\ settled' = Settle({j})
          /\ Release(s, j, p1, cur)
     ELSE /\ phys' = [phys EXCEPT ![s] = p1]
          /\ cursor' = cur
          /\ UNCHANGED <<js, settled, slot, msgs, pool, nextGen, recycledOpen>>
  /\ UNCHANGED <<sup, inc, jslot, jgen, jreq, jpush, ver, crashes, waking,
                 slept, sleepGen, faults, blamed, failedRecreate, pending,
                 configures, grows, strays, goodVer, eVer, eGood, jtrue, vsync>>

WorkerAbort(s, j) ==
  /\ phys[s].alive /\ phys[s].hang = "none"
  /\ j \in phys[s].held \cap phys[s].creq
  /\ phys' = [phys EXCEPT ![s].held = @ \ {j}]
  /\ UNCHANGED <<sup, inc, pool, slot, js, jslot, jgen, jreq, jpush, settled,
                 ver, crashes, waking, slept, sleepGen, faults, nextGen, msgs,
                 leaked, blamed, failedRecreate, pending, configures, cursor,
                 recycledOpen, grows, strays, goodVer, eVer, eGood, jtrue, vsync>>

WorkerCancelAck(s, j) ==
  LET p == phys[s]
      p1 == [p EXCEPT !.creq = @ \ {j}]
      mine == js[j] = "cancelling" /\ jslot[j] = s /\ jgen[j] = p.gen
  IN
  /\ p.alive /\ p.hang = "none"
  /\ j \in p.creq \ p.held
  /\ IF mine
     THEN /\ js' = [js EXCEPT ![j] = "done"]
          /\ Release(s, j, p1, cursor)
     ELSE /\ phys' = [phys EXCEPT ![s] = p1]
          /\ UNCHANGED <<js, slot, msgs, pool, nextGen, cursor, recycledOpen>>
  /\ UNCHANGED <<sup, inc, jslot, jgen, jreq, jpush, settled, ver, crashes,
                 waking, slept, sleepGen, faults, leaked, blamed,
                 failedRecreate, pending, configures,
                 grows, strays, goodVer, eVer, eGood, jtrue, vsync>>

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
  /\ UNCHANGED <<sup, inc, pool, slot, jslot, jgen, jreq, jpush, ver, crashes,
                 waking, slept, sleepGen, faults, nextGen, msgs, leaked,
                 blamed, failedRecreate, pending, configures, cursor,
                 recycledOpen, grows, strays, goodVer, eVer, eGood, jtrue, vsync>>

QueuedDeadline(j) ==
  /\ js[j] = "queued"
  /\ js' = [js EXCEPT ![j] = "done"]
  /\ settled' = Settle({j})
  /\ UNCHANGED <<sup, inc, pool, slot, phys, jslot, jgen, jreq, jpush, ver,
                 crashes, waking, slept, sleepGen, faults, nextGen, msgs,
                 leaked, blamed, failedRecreate, pending, configures, cursor,
                 recycledOpen, grows, strays, goodVer, eVer, eGood, jtrue, vsync>>

SentDeadline(j) ==
  LET s == jslot[j] IN
  /\ Guard /= "deadline"
  /\ js[j] = "sent"
  /\ Unresponsive(s)
  /\ Teardown(s, ~waking, FALSE, msgs)
  /\ UNCHANGED faults
  /\ KeepsForTeardown

SlowJobDeadline(j) ==
  LET s == jslot[j] IN
  /\ js[j] = "sent"
  /\ Healthy(s) /\ ~waking
  /\ faults < MaxFaults
  /\ faults' = faults + 1
  /\ Teardown(s, TRUE, FALSE, msgs)
  /\ KeepsForTeardown

ConfirmTimeout(j) ==
  LET s == jslot[j] IN
  /\ Guard /= "confirm"
  /\ js[j] = "cancelling"
  /\ Unresponsive(s)
  /\ Teardown(s, ~waking, FALSE, msgs)
  /\ UNCHANGED faults
  /\ KeepsForTeardown

ReadyTimeout(s) ==
  /\ sup = "active"
  /\ slot[s].st \in {"starting", "syncing"}
  /\ Unresponsive(s)
  /\ Teardown(s, ~waking, FALSE, msgs)
  /\ UNCHANGED faults
  /\ KeepsForTeardown

AckTimeout(s) ==
  /\ Guard /= "acktimeout"
  /\ sup = "active"
  /\ slot[s].st \in {"ready", "busy"}
  /\ Current(s) /\ phys[s].acked < phys[s].pushed
  /\ Unresponsive(s)
  /\ Teardown(s, ~waking, FALSE, msgs)
  /\ UNCHANGED faults
  /\ KeepsForTeardown

Expire(s) ==
  /\ slot[s].st \in LiveSt
  /\ Current(s) /\ phys[s].hang = "sync"
  /\ slot[s].hb = "fresh"
  /\ slot' = [slot EXCEPT ![s].hb = "expired"]
  /\ UNCHANGED <<sup, inc, pool, phys, js, jslot, jgen, jreq, jpush, settled,
                 ver, crashes, waking, slept, sleepGen, faults, nextGen, msgs,
                 leaked, blamed, failedRecreate, pending, configures, cursor,
                 recycledOpen, grows, strays, goodVer, eVer, eGood, jtrue, vsync>>

HeartbeatArrives(s) ==
  /\ slot[s].st \in LiveSt
  /\ Current(s) /\ phys[s].hang /= "sync"
  /\ slot[s].hb = "expired"
  /\ slot' = [slot EXCEPT ![s].hb = "fresh"]
  /\ UNCHANGED <<sup, inc, pool, phys, js, jslot, jgen, jreq, jpush, settled,
                 ver, crashes, waking, slept, sleepGen, faults, nextGen, msgs,
                 leaked, blamed, failedRecreate, pending, configures, cursor,
                 recycledOpen, grows, strays, goodVer, eVer, eGood, jtrue, vsync>>

Sweep(s) ==
  /\ sup = "active"
  /\ slot[s].st \in LiveSt
  /\ slot[s].hb = "expired"
  /\ ~waking
  /\ Teardown(s, TRUE, TRUE, msgs)
  /\ UNCHANGED faults
  /\ KeepsForTeardown

Sleep ==
  /\ SleepMax > 0
  /\ ~slept
  /\ slept' = TRUE
  /\ waking' = TRUE
  /\ sleepGen' = nextGen
  /\ slot' = [s \in Slots |-> IF slot[s].st \in LiveSt
                              THEN [slot[s] EXCEPT !.hb = "expired"]
                              ELSE slot[s]]
  /\ UNCHANGED <<sup, inc, pool, phys, js, jslot, jgen, jreq, jpush, settled,
                 ver, crashes, faults, nextGen, msgs, leaked, blamed,
                 failedRecreate, pending, configures, cursor, recycledOpen,
                 grows, strays, goodVer, eVer, eGood, jtrue, vsync>>

WakeRefresh ==
  /\ waking
  /\ waking' = FALSE
  /\ slot' = IF Guard = "wake" THEN slot
             ELSE [s \in Slots |-> [slot[s] EXCEPT !.hb = "fresh"]]
  /\ UNCHANGED <<sup, inc, pool, phys, js, jslot, jgen, jreq, jpush, settled,
                 ver, crashes, slept, sleepGen, faults, nextGen, msgs, leaked,
                 blamed, failedRecreate, pending, configures, cursor,
                 recycledOpen, grows, strays, goodVer, eVer, eGood, jtrue, vsync>>

WorkerDies(s) ==
  /\ faults < MaxFaults
  /\ phys[s].alive
  /\ faults' = faults + 1
  /\ phys' = [phys EXCEPT ![s] = Dead(phys[s])]
  /\ msgs' = msgs \cup {CloseOf(s)}
  /\ UNCHANGED <<sup, inc, pool, slot, js, jslot, jgen, jreq, jpush, settled,
                 ver, crashes, waking, slept, sleepGen, nextGen, leaked,
                 blamed, failedRecreate, pending, configures, cursor,
                 recycledOpen, grows, strays, goodVer, eVer, eGood, jtrue, vsync>>

WorkerHangs(s, kind) ==
  /\ faults < MaxFaults
  /\ phys[s].alive /\ phys[s].hang = "none"
  /\ faults' = faults + 1
  /\ phys' = [phys EXCEPT ![s].hang = kind]
  /\ UNCHANGED <<sup, inc, pool, slot, js, jslot, jgen, jreq, jpush, settled,
                 ver, crashes, waking, slept, sleepGen, nextGen, msgs, leaked,
                 blamed, failedRecreate, pending, configures, cursor,
                 recycledOpen, grows, strays, goodVer, eVer, eGood, jtrue, vsync>>

HeapGrows(s) ==
  /\ grows < MaxGrow
  /\ phys[s].alive /\ ~phys[s].heavy
  /\ grows' = grows + 1
  /\ phys' = [phys EXCEPT ![s].heavy = TRUE]
  /\ UNCHANGED <<sup, inc, pool, slot, js, jslot, jgen, jreq, jpush, settled,
                 ver, crashes, waking, slept, sleepGen, faults, nextGen, msgs,
                 leaked, blamed, failedRecreate, pending, configures, cursor,
                 recycledOpen, strays, goodVer, eVer, eGood, jtrue, vsync>>

RecycleIdle(s) ==
  LET refill == Queued /= {} IN
  /\ sup = "active" /\ pool = "running"
  /\ slot[s].st = "ready" /\ Owned(s) = {}
  /\ Current(s) /\ CanRecycle(s)
  /\ recycledOpen' = (recycledOpen \/ cursor = s)
  /\ cursor' = IF cursor = s THEN 0 ELSE cursor
  /\ slot' = [slot EXCEPT ![s] = IF refill THEN Starting(nextGen, inc)
                                 ELSE [slot[s] EXCEPT !.st = "stopped"]]
  /\ phys' = [phys EXCEPT ![s] = IF refill THEN Fresh(nextGen, inc)
                                 ELSE Dead(phys[s])]
  /\ msgs' = msgs \cup {CloseOf(s)}
  /\ nextGen' = IF refill THEN nextGen + 1 ELSE nextGen
  /\ UNCHANGED <<sup, inc, pool, js, jslot, jgen, jreq, jpush, settled, ver,
                 crashes, waking, slept, sleepGen, faults, leaked, blamed,
                 failedRecreate, pending, configures, grows, strays, goodVer, eVer, eGood, jtrue, vsync>>

CursorCloses ==
  /\ cursor /= 0
  /\ cursor' = 0
  /\ UNCHANGED <<sup, inc, pool, slot, phys, js, jslot, jgen, jreq, jpush,
                 settled, ver, crashes, waking, slept, sleepGen, faults,
                 nextGen, msgs, leaked, blamed, failedRecreate, pending,
                 configures, recycledOpen, grows, strays, goodVer, eVer, eGood, jtrue, vsync>>

Fenced(m) ==
  LET s == m[2] IN
  /\ sup = "active"
  /\ slot[s].st \in LiveSt
  /\ (Guard = "gen" \/ m[3] = slot[s].gen)
  /\ (Guard \in {"gen", "incarnation"} \/ m[1] = slot[s].inc)

DeliverClose(m) ==
  /\ m \in msgs
  /\ IF Fenced(m)
     THEN Teardown(m[2], ~waking, TRUE, msgs \ {m})
     ELSE /\ msgs' = msgs \ {m}
          /\ UNCHANGED <<sup, pool, slot, phys, js, settled, crashes, blamed,
                         cursor>>
  /\ UNCHANGED faults
  /\ KeepsForTeardown

RestartEarly(s) ==
  /\ pool = "running" /\ slot[s].st = "restarting"
  /\ slot[s].timer = "early"
  /\ slot' = [slot EXCEPT ![s].timer = IF Guard = "timer" THEN "none"
                                                         ELSE "due"]
  /\ UNCHANGED <<sup, inc, pool, phys, js, jslot, jgen, jreq, jpush, settled,
                 ver, crashes, waking, slept, sleepGen, faults, nextGen, msgs,
                 leaked, blamed, failedRecreate, pending, configures, cursor,
                 recycledOpen, grows, strays, goodVer, eVer, eGood, jtrue, vsync>>

RestartDue(s) ==
  /\ sup = "active" /\ pool = "running"
  /\ slot[s].st = "restarting" /\ slot[s].timer = "due"
  /\ IF Queued /= {}
     THEN /\ slot' = [slot EXCEPT ![s] = Starting(nextGen, inc)]
          /\ phys' = [phys EXCEPT ![s] = Fresh(nextGen, inc)]
          /\ nextGen' = nextGen + 1
     ELSE /\ slot' = [slot EXCEPT ![s].st = "stopped", ![s].timer = "none"]
          /\ UNCHANGED <<phys, nextGen>>
  /\ UNCHANGED <<sup, inc, pool, js, jslot, jgen, jreq, jpush, settled, ver,
                 crashes, waking, slept, sleepGen, faults, msgs, leaked,
                 blamed, failedRecreate, pending, configures, cursor,
                 recycledOpen, grows, strays, goodVer, eVer, eGood, jtrue, vsync>>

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
  /\ cursor' = IF cursor \in killed THEN 0 ELSE cursor
  /\ UNCHANGED <<sup, inc, jslot, jgen, jreq, jpush, ver, crashes, waking,
                 slept, sleepGen, faults, nextGen, leaked, blamed,
                 failedRecreate, pending, configures, recycledOpen, grows,
                 strays, goodVer, eVer, eGood, jtrue, vsync>>

Close ==
  /\ sup /= "closed"
  /\ PoolStop(msgs, "closed")
  /\ UNCHANGED <<inc, jslot, jgen, jreq, jpush, ver, crashes, waking, slept,
                 sleepGen, faults, nextGen, leaked, blamed, failedRecreate,
                 pending, configures, recycledOpen, grows, strays, goodVer, eVer, eGood, jtrue, vsync>>

Configure ==
  /\ configures < MaxConfigure
  /\ sup /= "closed"
  /\ configures' = configures + 1
  /\ inc' = inc + 1
  /\ pending' = pending \cup {inc + 1}
  /\ PoolStop(msgs, "starting")
  /\ UNCHANGED <<jslot, jgen, jreq, jpush, ver, crashes, waking, slept,
                 sleepGen, faults, nextGen, leaked, blamed, failedRecreate,
                 recycledOpen, grows, strays, goodVer, eVer, eGood, jtrue, vsync>>

CooldownDue ==
  /\ sup = "cooldown"
  /\ sup' = "recreating"
  /\ inc' = inc + 1
  /\ pending' = pending \cup {inc + 1}
  /\ UNCHANGED <<pool, slot, phys, js, jslot, jgen, jreq, jpush, settled,
                 ver, crashes, waking, slept, sleepGen, faults, nextGen, msgs,
                 leaked, blamed, failedRecreate, configures, cursor,
                 recycledOpen, grows, strays, goodVer, eVer, eGood, jtrue, vsync>>

StartReturns(i) ==
  LET g == IF Guard = "incarnation" THEN 1 ELSE nextGen
      current == i = inc /\ sup \in StartingSup
  IN
  /\ i \in pending
  /\ pending' = pending \ {i}
  /\ IF current
     THEN /\ sup' = "active"
          /\ pool' = "running"
          /\ crashes' = 0
          /\ slot' = [s \in Slots |-> IF s = 1 THEN Starting(g, inc)
                                               ELSE ColdSlot]
          /\ phys' = [phys EXCEPT ![1] = Fresh(g, inc)]
          /\ nextGen' = g + 1
          /\ eVer' = IF Guard = "versync" THEN goodVer
                     ELSE IF Guard = "asyncpush" THEN eVer ELSE ver
          /\ eGood' = IF Guard = "asyncpush" THEN eGood ELSE goodVer
          /\ vsync' = (Guard = "asyncpush")
          /\ UNCHANGED strays
     ELSE /\ strays' = IF Guard = "spawn" THEN strays + 1 ELSE strays
          /\ UNCHANGED <<sup, pool, crashes, slot, phys, nextGen, eVer, eGood,
                         vsync>>
  /\ UNCHANGED <<inc, js, jslot, jgen, jreq, jpush, settled, ver, waking,
                 slept, sleepGen, faults, msgs, leaked, blamed,
                 failedRecreate, configures, cursor, recycledOpen, grows, goodVer, jtrue>>

LateVersionSync ==
  /\ vsync
  /\ vsync' = FALSE
  /\ eVer' = ver
  /\ eGood' = goodVer
  /\ UNCHANGED <<sup, inc, pool, slot, phys, js, jslot, jgen, jreq, jpush,
                 settled, ver, crashes, waking, slept, sleepGen, faults,
                 nextGen, msgs, leaked, blamed, failedRecreate, pending,
                 configures, cursor, recycledOpen, grows, strays, goodVer,
                 jtrue>>

StartFails(i) ==
  /\ i \in pending /\ i = inc /\ sup \in StartingSup /\ ~failedRecreate
  /\ pending' = pending \ {i}
  /\ failedRecreate' = TRUE
  /\ sup' = "cooldown"
  /\ UNCHANGED <<inc, pool, slot, phys, js, jslot, jgen, jreq, jpush,
                 settled, ver, crashes, waking, slept, sleepGen, faults,
                 nextGen, msgs, leaked, blamed, configures, cursor,
                 recycledOpen, grows, strays, goodVer, eVer, eGood, jtrue, vsync>>

WorkerStep(s) ==
  \/ WorkerReady(s) \/ WorkerAck(s)
  \/ \E j \in Jobs : WorkerFinish(s, j) \/ WorkerAbort(s, j)
                     \/ WorkerCancelAck(s, j)

ExecutorStep(s) ==
  \/ Spawn(s) \/ ReadyTimeout(s) \/ AckTimeout(s) \/ Sweep(s)
  \/ HeartbeatArrives(s) \/ Expire(s) \/ RestartEarly(s) \/ RestartDue(s)
  \/ RecycleIdle(s)
  \/ \E j \in Jobs : Dispatch(s, j)

Next ==
  \/ Refresh \/ RefreshFails \/ Sleep \/ WakeRefresh \/ Drain \/ Close
  \/ Configure \/ CooldownDue \/ CursorCloses \/ LateVersionSync
  \/ \E i \in pending : StartReturns(i) \/ StartFails(i)
  \/ \E m \in msgs : DeliverClose(m)
  \/ \E j \in Jobs : Submit(j) \/ Cancel(j) \/ QueuedDeadline(j)
                     \/ SentDeadline(j) \/ SlowJobDeadline(j)
                     \/ ConfirmTimeout(j)
  \/ \E s \in Slots :
       \/ WorkerStep(s) \/ ExecutorStep(s) \/ WorkerDies(s) \/ HeapGrows(s)
       \/ \E kind \in {"async", "sync"} : WorkerHangs(s, kind)

Fairness ==
  /\ WF_vars(WakeRefresh) /\ WF_vars(CooldownDue) /\ WF_vars(LateVersionSync)
  /\ WF_vars(\E i \in pending : StartReturns(i) \/ StartFails(i))
  /\ WF_vars(\E m \in msgs : DeliverClose(m))
  /\ \A j \in Jobs :
       /\ WF_vars(SentDeadline(j)) /\ WF_vars(ConfirmTimeout(j))
       /\ WF_vars(QueuedDeadline(j) /\ Stranded(j))
  /\ \A s \in Slots :
       /\ WF_vars(WorkerStep(s)) /\ WF_vars(Spawn(s))
       /\ WF_vars(ReadyTimeout(s)) /\ WF_vars(AckTimeout(s))
       /\ WF_vars(Sweep(s)) /\ WF_vars(Expire(s))
       /\ WF_vars(HeartbeatArrives(s))
       /\ WF_vars(RestartEarly(s)) /\ WF_vars(RestartDue(s))
       /\ WF_vars(RecycleIdle(s))
       /\ WF_vars(\E j \in Jobs : Dispatch(s, j))

Spec == Init /\ [][Next]_vars /\ Fairness

SettledOnce == \A j \in Jobs : settled[j] <= 1

SettlementMatchesState ==
  \A j \in Jobs : (settled[j] = 1) <=> (js[j] \in {"cancelling", "done"})

InflightAtMostLimit ==
  \A s \in Slots : Cardinality(phys[s].held \cup phys[s].creq) <= Limit

NoLeakedWorker ==
  /\ strays = 0
  /\ \A s \in Slots : slot[s].st \in {"stopped", "restarting"}
                        => ~phys[s].alive
  /\ (sup \in {"closed", "cooldown", "recreating", "starting"}
        \/ pool = "stopped")
       => \A s \in Slots : ~phys[s].alive

RedactedOnly == ~leaked

HealthyNeverBlamed == ~blamed

NoCursorLostByRecycle == ~recycledOpen

EveryJobSettles ==
  \A j \in Jobs : (js[j] \in {"queued", "sent"}) ~> (settled[j] = 1)

CancelResolves ==
  \A j \in Jobs : (js[j] = "cancelling") ~> (js[j] = "done")

DrainStops == (pool = "draining") ~> (pool = "stopped")

NoSlotStuck ==
  \A s \in Slots :
    (slot[s].st \in {"starting", "syncing", "restarting"})
      ~> (slot[s].st \notin {"starting", "syncing", "restarting"})

PushAcked ==
  \A s \in Slots :
    (slot[s].st \in {"ready", "busy"} /\ Current(s)
       /\ phys[s].acked < phys[s].pushed)
      ~> (slot[s].st \notin {"ready", "busy"} \/ ~Current(s)
            \/ phys[s].acked >= phys[s].pushed)

Recovers ==
  (sup \in {"cooldown", "recreating", "starting"})
    ~> (sup \in {"active", "closed"})
====

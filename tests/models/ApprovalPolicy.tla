---- MODULE ApprovalPolicy ----
\* Approval policy enforcement model for Swarm (docs/architecture/approval-policy.md).
\* Models:
\* 1. Launch-mode routing (AlwaysRouteThroughDecide): every action goes through decideApproval.
\* 2. Policy tightening while a request is in flight (InvalidateOnPolicyChange): cache version check.
\* 3. Session resume / reopen / rehydrate after policy tightening (EnforceLivePolicy): no stale snapshot.
\* 4. Lookup / auth / unknown-thread errors (FailClosedOnError): errors always decide deny.
EXTENDS Naturals

CONSTANTS
  AlwaysRouteThroughDecide,
  EnforceLivePolicy,
  InvalidateOnPolicyChange,
  FailClosedOnError

Levels == {"always_allow", "always_ask", "never"}
Actions == {"normal", "denylisted"}
Outcomes == {"none", "allow", "deny", "ask"}

VARIABLES
  serverLevel,
  serverVersion,
  denylistActive,
  cacheVersion,
  cacheLevel,
  cacheDenylist,
  sessionState,
  snapshotLevel,
  reqState,
  reqAction,
  reqLookup,
  reqOutcome,
  executedAllowed,
  allowedAfterTightenOnResume,
  staleCacheAllowed,
  errorNotDenied

vars == <<
  serverLevel, serverVersion, denylistActive,
  cacheVersion, cacheLevel, cacheDenylist,
  sessionState, snapshotLevel,
  reqState, reqAction, reqLookup, reqOutcome,
  executedAllowed, allowedAfterTightenOnResume,
  staleCacheAllowed, errorNotDenied
>>

Init ==
  /\ serverLevel = "always_allow"
  /\ serverVersion = 1
  /\ denylistActive = TRUE
  /\ cacheVersion = 1
  /\ cacheLevel = "always_allow"
  /\ cacheDenylist = TRUE
  /\ sessionState = "running"
  /\ snapshotLevel = "always_allow"
  /\ reqState = "idle"
  /\ reqAction = "normal"
  /\ reqLookup = "ok"
  /\ reqOutcome = "none"
  /\ executedAllowed = FALSE
  /\ allowedAfterTightenOnResume = FALSE
  /\ staleCacheAllowed = FALSE
  /\ errorNotDenied = FALSE

\* Server policy tightens from always_allow -> never (bumps policy_version).
TightenPolicy ==
  /\ serverVersion = 1
  /\ serverLevel' = "never"
  /\ serverVersion' = 2
  /\ UNCHANGED <<
       denylistActive, cacheVersion, cacheLevel, cacheDenylist,
       sessionState, snapshotLevel, reqState, reqAction, reqLookup, reqOutcome,
       executedAllowed, allowedAfterTightenOnResume, staleCacheAllowed, errorNotDenied
     >>

\* Work feed invalidates and refreshes the machine-local cache to the latest server version.
InvalidateCache ==
  /\ cacheVersion < serverVersion
  /\ cacheVersion' = serverVersion
  /\ cacheLevel' = serverLevel
  /\ cacheDenylist' = denylistActive
  /\ UNCHANGED <<
       serverLevel, serverVersion, denylistActive,
       sessionState, snapshotLevel, reqState, reqAction, reqLookup, reqOutcome,
       executedAllowed, allowedAfterTightenOnResume, staleCacheAllowed, errorNotDenied
     >>

\* Session crashes/stops and resumes (rehydrate / reopen).
ResumeSession ==
  /\ sessionState = "running"
  /\ reqState = "idle"
  /\ sessionState' = "resumed"
  /\ UNCHANGED <<
       serverLevel, serverVersion, denylistActive,
       cacheVersion, cacheLevel, cacheDenylist,
       snapshotLevel, reqState, reqAction, reqLookup, reqOutcome,
       executedAllowed, allowedAfterTightenOnResume, staleCacheAllowed, errorNotDenied
     >>

\* Agent issues a tool call / command request (either normal or denylisted, with lookup ok or error).
IssueRequest(action, lookup) ==
  /\ reqState = "idle"
  /\ action \in Actions
  /\ lookup \in {"ok", "error"}
  /\ reqState' = "pending"
  /\ reqAction' = action
  /\ reqLookup' = lookup
  /\ reqOutcome' = "none"
  /\ UNCHANGED <<
       serverLevel, serverVersion, denylistActive,
       cacheVersion, cacheLevel, cacheDenylist,
       sessionState, snapshotLevel,
       executedAllowed, allowedAfterTightenOnResume, staleCacheAllowed, errorNotDenied
     >>

\* Bypass path when AlwaysRouteThroughDecide = FALSE (e.g. approvalPolicy: "never" or bypassPermissions).
BypassLaunchAllow ==
  /\ ~AlwaysRouteThroughDecide
  /\ reqState = "pending"
  /\ reqState' = "done"
  /\ reqOutcome' = "allow"
  /\ executedAllowed' = (executedAllowed \/ (reqAction = "denylisted" /\ denylistActive))
  /\ UNCHANGED <<
       serverLevel, serverVersion, denylistActive,
       cacheVersion, cacheLevel, cacheDenylist,
       sessionState, snapshotLevel, reqAction, reqLookup,
       allowedAfterTightenOnResume, staleCacheAllowed, errorNotDenied
     >>

\* Single enforcement point: decideApproval.
DecideApproval ==
  /\ reqState = "pending"
  /\ LET
       \* If InvalidateOnPolicyChange is TRUE, stale cache cannot be served when serverVersion > cacheVersion.
       mustRefresh == InvalidateOnPolicyChange /\ cacheVersion < serverVersion
       effLevel ==
         IF ~EnforceLivePolicy /\ sessionState = "resumed"
           THEN snapshotLevel
           ELSE IF mustRefresh THEN serverLevel ELSE cacheLevel
       effDeny ==
         IF mustRefresh THEN denylistActive ELSE cacheDenylist
       usedStaleCache == (~mustRefresh /\ cacheVersion < serverVersion)
       outcome ==
         IF reqLookup = "error" THEN
           IF FailClosedOnError THEN "deny" ELSE "ask"
         ELSE IF reqAction = "denylisted" /\ effDeny THEN
           "deny"
         ELSE IF effLevel = "never" THEN
           "deny"
         ELSE IF effLevel = "always_ask" THEN
           "ask"
         ELSE
           "allow"
     IN
       /\ reqState' = "done"
       /\ reqOutcome' = outcome
       /\ executedAllowed' =
            (executedAllowed \/ (outcome = "allow" /\ reqAction = "denylisted" /\ denylistActive))
       /\ allowedAfterTightenOnResume' =
            (allowedAfterTightenOnResume \/ (outcome = "allow" /\ sessionState = "resumed" /\ serverLevel = "never"))
       /\ staleCacheAllowed' =
            (staleCacheAllowed \/ (outcome = "allow" /\ usedStaleCache /\ serverLevel = "never"))
       /\ errorNotDenied' =
            (errorNotDenied \/ (reqLookup = "error" /\ outcome # "deny"))
       /\ UNCHANGED <<
            serverLevel, serverVersion, denylistActive,
            cacheVersion, cacheLevel, cacheDenylist,
            sessionState, snapshotLevel, reqAction, reqLookup
          >>

ResetRequest ==
  /\ reqState = "done"
  /\ reqState' = "idle"
  /\ reqOutcome' = "none"
  /\ UNCHANGED <<
       serverLevel, serverVersion, denylistActive,
       cacheVersion, cacheLevel, cacheDenylist,
       sessionState, snapshotLevel, reqAction, reqLookup,
       executedAllowed, allowedAfterTightenOnResume, staleCacheAllowed, errorNotDenied
     >>

Next ==
  \/ TightenPolicy
  \/ InvalidateCache
  \/ ResumeSession
  \/ \E a \in Actions, l \in {"ok", "error"} : IssueRequest(a, l)
  \/ BypassLaunchAllow
  \/ DecideApproval
  \/ ResetRequest

Spec == Init /\ [][Next]_vars

DenylistNeverAllowed == ~executedAllowed
NoAllowedAfterTightenOnResume == ~allowedAfterTightenOnResume
NoStaleCacheAllow == ~staleCacheAllowed
ErrorAlwaysDenies == ~errorNotDenied

====

import {
  META_STORE_KEYS,
  WEB_COLLECTION_KEYS,
  isPersistedClientStoreKey,
} from "../clientSyncRegistry";

export { WEB_COLLECTION_KEYS };

export const COMPOSER_RETRY_PREFIX = "composerRetry:v1:";

export const RETIRED_META_KEYS = [
  "messages",
  "pagination",
  "sidePanelOpen",
  "sidePanelUserClosed",
  "teamUnreadCount",
  "conversations",
];

import { CACHE_SCHEMA_VERSION } from "@codecast/client-store/cache-schema-version";

export { CACHE_SCHEMA_VERSION };
export const SQLITE_CACHE_SCHEMA_VERSION = CACHE_SCHEMA_VERSION + 1;
export const CACHE_SCHEMA_SIGNATURE =
  "accountPool|agentChains|agentDefinitions|agentTaskRuns|agentTasks|anchorSpaces|anchors|artifacts|bucketAssignments|buckets|callDetails|callList|capabilityBindings|capabilityState|changeEditions|changeLive|changeStories|changeStorySessions|changeWorks|chatAuthors|chatChannels|chatMessages|chatReactions|chatReads|chatSlackLinks|chatSlackPeople|chatThreadSummaries|checkouts|codeComments|comments|commits|composerSuggestions|conversationPages|conversations|dataResults|decisionComments|decisionDetails|decisionStacks|decisionThreads|deployDetails|deployReach|deployTargets|docDetails|docs|envStandings|expectationsOverview|extRows|externalEvents|flowMaps|foreignTriggers|guestSuggestions|handledDecisions|harnessChanges|initiativeUpdates|initiatives|issueSyncSources|lineCards|lineDeploys|lineDispatch|lineGraphEditability|lineGraphVersions|lineLabels|lineOccurrences|lineReviews|lineStages|lineTimeline|lineTries|liveElements|liveFlows|liveHeads|liveVersions|machineResources|managedSessions|meetingBotSettings|meetingBots|meetingCalendarEvents|messageFeed|modState|mods|mySends|notifications|opsAppCalls|opsApps|opsCiRuns|opsEvents|opsGroups|opsReplayTallies|opsReplayTimelines|opsReplays|opsSamples|opsSources|opsWatchSeries|opsWatches|orgLog|orgLogRows|orgProposalChanges|orgProposals|orgTemplateInstances|pageEmbeds|pageThreads|pendingPermissions|permissionRules|pipelines|plans|prGuides|projectExpectations|projectOutputs|projectTeammateSources|projectUpdates|projects|pullRequestDetails|pullRequestSessions|pullRequests|quoteDrafts|removedRows|repoBrowse|repoBrowseAccess|repoFlows|runGraphs|savedViews|secretHistory|secrets|sessionCommands|sessionDecisions|sessionFlows|sessionGoals|sessionIndex|sessionReads|sessions|settingsData|shipTargets|sideAnswers|signals|stationInputs|taskComments|taskEvidence|tasks|teamDeploys|teamKitItems|teamPrompts|threadInbox|trialCards|trialProjects|trialRuns|trialSpend|viewerRoles|weeklyCards|workflowRuns|workflows";

export const SYSTEM_TABLES = {
  meta: "key",
  pendingEntries: "key",
  // No index, on purpose. Every dispatch puts a row here and deletes it on ack,
  // and Chromium never removes the index entry of a deleted row while a
  // connection stays open: a read through the index steps over every dead
  // entry since boot to learn the table is empty. With a `ts` index, loading
  // this empty table took 476ms in a day-old tab (3ms by primary key) and
  // pinned the desktop app's browser process. loadOutbox sorts the few live rows.
  dispatchOutbox: "id",
} as const;

export function cacheSchemaSignature(): string {
  return [...WEB_COLLECTION_KEYS].sort().join("|");
}

export const META_KEYS = new Set<string>(
  META_STORE_KEYS.filter((key) => !WEB_COLLECTION_KEYS.has(key)),
);

// A top-level store key is durable iff it maps to a dedicated collection table
// or is whitelisted as a meta blob. Keys that satisfy neither are silently
// dropped on write — the class of bug that lost pending user messages.
export function isPersistedStoreKey(key: string): boolean {
  return isPersistedClientStoreKey(key);
}

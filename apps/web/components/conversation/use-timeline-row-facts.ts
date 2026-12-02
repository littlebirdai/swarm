import { useMemo } from "react";
import {
  agentForksFromAnyMessage,
  isHostedAgentType,
} from "@codecast/agent-clients/agentClients";
import { foldHostedRetries, type RetryFoldRow } from "../../lib/hostedNotice";
import {
  pickFeatureMoment,
  type MomentFeature,
} from "../../lib/featureMoments";
import { useOfferedFeatures } from "../agentFeatures/useFeatureOffer";
import type { FeatureMoment, RetryFold } from "./timeline-row-context";
import type { Message, TimelineItem, UserMessageKind } from "./types";

const MOMENT_FEATURES: readonly MomentFeature[] = [
  "decide",
  "visual",
  "publish",
];
const AWAITING_HUMAN = new Set(["idle", "waiting", "done"]);

export interface TimelineRowFactsInput {
  timeline: TimelineItem[];
  userMsgKindMap: Map<string, UserMessageKind>;
  agentType: string | undefined;
  agentStatus: string | undefined;
}

export interface TimelineRowFacts {
  retryFold: RetryFold;
  forkAnyMessage: boolean;
  forkTipUuid: string | undefined;
  featureMoment: FeatureMoment;
}

export function useTimelineRowFacts({
  timeline,
  userMsgKindMap,
  agentType,
  agentStatus,
}: TimelineRowFactsInput): TimelineRowFacts {
  const retryFold = useMemo(() => {
    if (!isHostedAgentType(agentType)) return null;
    const rows: RetryFoldRow[] = [];
    for (const item of timeline) {
      if (item?.type !== "message") continue;
      const m = item.data as Message;
      const kind =
        m.role === "user"
          ? (userMsgKindMap.get(m._id)?.kind ?? "normal")
          : null;
      rows.push({ ...m, person: kind === "normal" || kind === "direct_user" });
    }
    return {
      ...foldHostedRetries(rows),
      personTurns: rows.filter((r) => r.person).length,
    };
  }, [timeline, userMsgKindMap, agentType]);
  const forkAnyMessage = agentForksFromAnyMessage(agentType);
  const forkTipUuid = useMemo(() => {
    if (forkAnyMessage) return undefined;
    for (let i = timeline.length - 1; i >= 0; i--) {
      const it = timeline[i];
      if (it.type === "message" && it.data.message_uuid)
        return it.data.message_uuid;
    }
    return undefined;
  }, [forkAnyMessage, timeline]);
  const offeredFeatures = useOfferedFeatures(MOMENT_FEATURES);
  const momentAwaitsHuman = !!agentStatus && AWAITING_HUMAN.has(agentStatus);
  const momentWorking = agentStatus === "working" || agentStatus === "thinking";
  const featureMoment = useMemo(() => {
    if (!offeredFeatures || isHostedAgentType(agentType)) return null;
    const messages: { id: string; text: string }[] = [];
    for (const it of timeline) {
      if (
        it.type === "message" &&
        it.data.role === "assistant" &&
        typeof it.data.content === "string"
      ) {
        messages.push({ id: it.data._id, text: it.data.content });
      }
    }
    const offered = new Set(offeredFeatures.split(" "));
    return pickFeatureMoment(
      messages,
      { needsInput: momentAwaitsHuman, working: momentWorking },
      (slug) => offered.has(slug),
    );
  }, [offeredFeatures, timeline, momentAwaitsHuman, momentWorking, agentType]);
  return { retryFold, forkAnyMessage, forkTipUuid, featureMoment };
}

import { cliSessionClassifier } from "./cliSessionClassifier";
import { query } from "./functions";
import { v } from "convex/values";
import { Doc, Id } from "./_generated/dataModel";
import { normalizeWorkStateFilter } from "./inboxFilters";
import { resolveLabelConvIds } from "./buckets";
import { projectOverlaps } from "./projectPaths";
import {
  parseSearchTerms,
  rankConversationsByCoverage,
  groupMessagesByConversation,
} from "./searchCore";
import { getAuthenticatedUserId } from "./lib/conversationHelpers";
import { fetchMessageSearchPool } from "./lib/sessionSearchPool";
import {
  resolveReadScope,
  scopeLabels,
  type ReadScope,
} from "./lib/sessionSearchScope";
import { clampInt, etagOf } from "./lib/cli-etag";
import {
  buildFeedRows,
  sessionEtagParts,
  type FeedConversation,
  type FeedRow,
} from "./lib/cli-feed-rows";

export const feedForCLI = query({
  args: {
    // Optional so the WEB can call this too (session auth) — the new-session
    // page previews exactly what the stable-context hook will inject, from the
    // same query with the same params. The CLI always passes a token.
    api_token: v.optional(v.string()),
    limit: v.optional(v.number()),
    offset: v.optional(v.number()),
    start_time: v.optional(v.number()),
    end_time: v.optional(v.number()),
    query: v.optional(v.string()),
    project_path: v.optional(v.string()),
    team_id: v.optional(v.id("teams")),
    member_name: v.optional(v.string()),
    mine_only: v.optional(v.boolean()),
    live_only: v.optional(v.boolean()),
    state: v.optional(v.string()),
    label: v.optional(v.string()),
    // `cast feed -g`: every team the caller belongs to, rows labelled by team.
    // Unset, the feed reads one workspace: the named or mapped team, else the
    // active team, else personal.
    all_teams: v.optional(v.boolean()),
    if_none_match: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      return { error: "Unauthorized" };
    }
    const user = await ctx.db.get(authUserId);
    if (!user) {
      return { error: "User not found" };
    }

    const limit = args.limit ?? 10;
    const offset = args.offset ?? 0;
    const projectPath = args.project_path;
    const startTime = args.start_time;
    const endTime = args.end_time ?? Date.now();
    const query = args.query?.trim();

    const scope = await resolveReadScope(ctx, authUserId, user, {
      teamId: args.team_id,
      projectPath: args.project_path,
      allTeams: args.all_teams,
    });
    if ("error" in scope) return { error: scope.error };
    const {
      teamUsers,
      teamIds: effectiveTeamIds,
      ownTeamId: resolvedTeamId,
    } = scope;
    const teamUserMap = scope.userById;
    const effectiveTeamIdSet = new Set(
      effectiveTeamIds.map((id) => id.toString()),
    );

    let filterUserId: string | null = null;
    if (args.mine_only) {
      filterUserId = authUserId.toString();
    } else if (args.member_name) {
      const memberNameLower = args.member_name.toLowerCase();
      const matchingMember = teamUsers.find((u) => {
        const name = u.name?.toLowerCase() || "";
        const email = u.email?.toLowerCase() || "";
        return (
          name.includes(memberNameLower) || email.includes(memberNameLower)
        );
      });
      if (!matchingMember) {
        return { error: `No team member found matching "${args.member_name}"` };
      }
      filterUserId = matchingMember._id.toString();
    }

    // Label filter: the labeled set IS the candidate pool. Labels exist to park
    // old sessions, which the recency-window fetches below would miss, so when a
    // label is given we hydrate its conversations directly instead.
    let labelConvIds: Set<string> | null = null;
    let labeledConvs: NonNullable<
      Awaited<ReturnType<typeof ctx.db.get<"conversations">>>
    >[] = [];
    if (args.label) {
      const resolved = await resolveLabelConvIds(ctx, authUserId, args.label);
      if ("error" in resolved) return { error: resolved.error };
      const hydrated = await Promise.all(
        [...resolved.convIds]
          .slice(0, 200)
          .map((id) => ctx.db.get(id as Id<"conversations">)),
      );
      labeledConvs = hydrated.filter(
        (c): c is (typeof labeledConvs)[number] => c !== null,
      );
      // Labels are project-bounded by default: the CLI passes cwd unless -g.
      if (args.project_path) {
        const bound = args.project_path;
        labeledConvs = labeledConvs.filter(
          (c) =>
            projectOverlaps(bound, c.project_path) ||
            projectOverlaps(bound, (c as any).git_root),
        );
      }
      labelConvIds = new Set(labeledConvs.map((c) => c._id.toString()));
    }

    let matchingConvIds: Set<string> | null = null;
    let queryMatchedOwnConversations: typeof ownConversations = [];
    let queryMatchedTeamConversations: typeof ownConversations = [];
    if (query && query.length >= 2) {
      // Single combined lookup (see fetchMessageSearchPool), then best-coverage
      // selection instead of a strict all-terms AND.
      const terms = parseSearchTerms(query);
      const { pool: searchResults } = await fetchMessageSearchPool(ctx, terms, {
        userId: authUserId,
        teamIds: effectiveTeamIds,
      });

      const rankedMatches = rankConversationsByCoverage(
        groupMessagesByConversation(searchResults, terms),
        terms,
      );
      matchingConvIds = new Set(rankedMatches.map((r) => r.convId));

      const matchedConvs = await Promise.all(
        Array.from(matchingConvIds)
          .slice(0, 25)
          .map(async (convId) => {
            try {
              return await ctx.db.get(convId as Id<"conversations">);
            } catch {
              return null;
            }
          }),
      );
      const validConvs = matchedConvs.filter(
        (c): c is NonNullable<typeof c> => c !== null,
      );

      // Filter own conversations by team when team is resolved
      queryMatchedOwnConversations = validConvs.filter((c) => {
        if (c.user_id.toString() !== authUserId.toString()) return false;
        if (resolvedTeamId) {
          const convTeamId = (
            (c as any).team_id ?? (c as any).active_team_id
          )?.toString();
          if (!convTeamId || !effectiveTeamIdSet.has(convTeamId)) return false;
        }
        return true;
      });

      const teamUserIdSet = new Set(
        teamUsers
          .filter((u) => u._id.toString() !== authUserId.toString())
          .map((u) => u._id.toString()),
      );
      // A message match is content: only sessions whose content may show.
      queryMatchedTeamConversations = validConvs.filter(
        (c) =>
          teamUserIdSet.has(c.user_id.toString()) && scope.contentVisible(c),
      );
    }

    const fetchLimit = query
      ? Math.min(offset + limit + 20, 100)
      : Math.min(offset + limit + 50, 200);
    // When the caller sets a date window, bound the index range itself. The
    // recency fetches below only see the newest rows per user, so an older
    // window post-filtered against them always came back empty — the range
    // has to ride by_user_updated for old windows to return their own top-N.
    const hasTimeWindow =
      args.start_time !== undefined || args.end_time !== undefined;
    const boundByWindow = <Q extends { gte: any; lte: any }>(q: Q): Q => {
      let qq: any = q;
      if (args.start_time !== undefined)
        qq = qq.gte("updated_at", args.start_time);
      if (args.end_time !== undefined) qq = qq.lte("updated_at", args.end_time);
      return qq;
    };
    const readsOnlyTeammate =
      filterUserId !== null && filterUserId !== authUserId.toString();
    let ownConversations = readsOnlyTeammate
      ? []
      : labelConvIds
        ? labeledConvs.filter(
            (c) => c.user_id.toString() === authUserId.toString(),
          )
        : await ctx.db
            .query("conversations")
            .withIndex("by_user_updated", (q) =>
              boundByWindow(q.eq("user_id", authUserId)),
            )
            .order("desc")
            .take(fetchLimit);

    // Merge in query-matched conversations that might be older
    if (!readsOnlyTeammate && queryMatchedOwnConversations.length > 0) {
      const existingIds = new Set(
        ownConversations.map((c) => c._id.toString()),
      );
      const additionalConvs = queryMatchedOwnConversations.filter(
        (c) => !existingIds.has(c._id.toString()),
      );
      ownConversations = [...ownConversations, ...additionalConvs];
    }

    // Include non-private team conversations whose team_id matches effective teams
    let teamConversations: typeof ownConversations = [];
    if (effectiveTeamIds.length > 0 && !args.mine_only) {
      const visibleTeamMembers = teamUsers.filter(
        (u) =>
          u._id.toString() !== authUserId.toString() &&
          (filterUserId === null || u._id.toString() === filterUserId) &&
          (u.activity_visibility || "detailed") !== "hidden",
      );

      const visibleMemberIds = new Set(
        visibleTeamMembers.map((u) => u._id.toString()),
      );
      const isVisibleTeamConv = (c: (typeof ownConversations)[number]) =>
        scope.isVisible(c);

      if (labelConvIds) {
        teamConversations = labeledConvs.filter(
          (c) =>
            visibleMemberIds.has(c.user_id.toString()) && isVisibleTeamConv(c),
        );
      } else {
        const teamMemberConvos = await Promise.all(
          visibleTeamMembers.map(async (member) => {
            const convos = await ctx.db
              .query("conversations")
              .withIndex("by_user_updated", (q) =>
                boundByWindow(q.eq("user_id", member._id)),
              )
              .order("desc")
              // Recency justifies 10 per member on the hot path; a dated window
              // is a deliberate archaeology query, so give it real coverage.
              .take(hasTimeWindow ? 50 : 10);
            return convos.filter(isVisibleTeamConv);
          }),
        );
        teamConversations = teamMemberConvos.flat();
      }

      // Merge in query-matched team conversations that might be older than top-20
      if (queryMatchedTeamConversations.length > 0) {
        const existingTeamIds = new Set(
          teamConversations.map((c) => c._id.toString()),
        );
        const additionalTeam = queryMatchedTeamConversations.filter(
          (c) => !existingTeamIds.has(c._id.toString()),
        );
        teamConversations = [...teamConversations, ...additionalTeam];
      }
    }

    const isOwnConversation = (c: (typeof ownConversations)[number]) =>
      c.user_id.toString() === authUserId.toString();

    // Sessions this user OWNS belong in their feed even in --mine scope (they're
    // run by another account, so the scans above miss them when mine_only skips
    // team conversations entirely). Explicit assignment outranks default team
    // visibility — mirror computeInboxSessions. Reads the canonical owner SET
    // (session_owners), so a SECONDARY owner is included, not just the primary
    // held in the owner_user_id cache.
    const myOwnerRows = args.member_name
      ? []
      : await ctx.db
          .query("session_owners")
          .withIndex("by_user", (q: any) => q.eq("user_id", authUserId))
          .order("desc")
          .take(50);
    const myOwnedIds = new Set<string>(
      myOwnerRows.map((r: any) => r.conversation_id.toString()),
    );
    const isOwnedByMe = (c: { _id: { toString(): string } }) =>
      myOwnedIds.has(c._id.toString());

    const ownedConversations: typeof ownConversations = [];
    for (const r of myOwnerRows) {
      let conv: any = null;
      try {
        conv = await ctx.db.get((r as any).conversation_id);
      } catch {
        conv = null;
      }
      if (!conv || isOwnConversation(conv)) continue;
      ownedConversations.push(conv);
    }

    const candidateById = new Map<string, (typeof ownConversations)[number]>();
    for (const c of [
      ...ownConversations,
      ...teamConversations,
      ...ownedConversations,
    ]) {
      candidateById.set(c._id.toString(), c);
    }

    let filteredConversations = [...candidateById.values()]
      .filter((c): c is (typeof ownConversations)[number] => {
        if (
          filterUserId &&
          c.user_id.toString() !== filterUserId &&
          !(args.mine_only && isOwnedByMe(c))
        )
          return false;
        if (labelConvIds && !labelConvIds.has(c._id.toString())) return false;

        // Team filter: when team is resolved from directory, filter own sessions by team
        if (resolvedTeamId && isOwnConversation(c)) {
          const convTeamId = (
            (c as any).team_id ?? (c as any).active_team_id
          )?.toString();
          if (!convTeamId || !effectiveTeamIdSet.has(convTeamId)) return false;
        }
        if (startTime && c.updated_at < startTime) return false;
        if (endTime && c.updated_at > endTime) return false;
        if (matchingConvIds && !matchingConvIds.has(c._id.toString())) {
          // Also match on conversation title/subtitle
          const titleText = [c.title, c.subtitle]
            .filter(Boolean)
            .join(" ")
            .toLowerCase();
          const queryLower = query?.toLowerCase() || "";
          const queryTerms = queryLower
            .split(/\s+/)
            .filter((w) => w.length > 1);
          const titleMatch =
            queryTerms.length > 0 &&
            queryTerms.every((w) => titleText.includes(w));
          if (!titleMatch) return false;
        }
        return true;
      })
      .sort((a, b) => b.updated_at - a.updated_at);

    const now = Date.now();
    const classifier = cliSessionClassifier(ctx, now);
    const liveStatusMap = new Map<string, string | undefined>();
    const managedMap = new Map<string, any>();
    for (const conv of filteredConversations) {
      const facts = await classifier.managedFor(conv);
      if (facts.session) managedMap.set(conv._id.toString(), facts.session);
      if (classifier.isLiveManaged(facts)) {
        liveStatusMap.set(conv._id.toString(), facts.session.agent_status);
      }
    }
    if (args.live_only) {
      filteredConversations = filteredConversations.filter((c) =>
        liveStatusMap.has(c._id.toString()),
      );
    }

    const stateFilter = normalizeWorkStateFilter(args.state);
    if (stateFilter === "pinned") {
      filteredConversations = filteredConversations.filter(
        (c) => !!c.inbox_pinned_at,
      );
    } else if (stateFilter === "hibernated") {
      filteredConversations = filteredConversations.filter(
        (c) => managedMap.get(c._id.toString())?.agent_status === "hibernated",
      );
    } else if (stateFilter === "live") {
      filteredConversations = filteredConversations.filter((c) =>
        liveStatusMap.has(c._id.toString()),
      );
    } else if (stateFilter) {
      // A work_state filter needs every candidate classified before paginating.
      const matching: typeof filteredConversations = [];
      for (const c of filteredConversations) {
        if ((await classifier.classify(c)).work_state === stateFilter)
          matching.push(c);
      }
      filteredConversations = matching;
    }

    const allConversations = filteredConversations.slice(
      offset,
      offset + Math.min(limit, 100),
    );

    const etag = etagOf({
      scope: projectPath || "global",
      sessions: allConversations.map((conv) =>
        sessionEtagParts(conv, managedMap.get(conv._id.toString())),
      ),
    });
    if (args.if_none_match !== undefined && args.if_none_match === etag) {
      return { unchanged: true as const, etag };
    }

    const results = await buildFeedRows(ctx, {
      scope,
      user,
      authUserId,
      classifier,
      conversations: allConversations,
    });

    return {
      conversations: results,
      scope: projectPath || "global",
      etag,
    };
  },
});

const TEAM_FEED_SCAN_FACTOR = 3;
const TEAM_FEED_SCAN_MAX = 150;

export const teamFeedForCLI = query({
  args: {
    api_token: v.optional(v.string()),
    team_id: v.optional(v.id("teams")),
    all_teams: v.optional(v.boolean()),
    per_member_limit: v.optional(v.number()),
    member_names: v.optional(v.array(v.string())),
    live_only: v.optional(v.boolean()),
    if_none_match: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      return { error: "Unauthorized" };
    }
    const user = await ctx.db.get(authUserId);
    if (!user) {
      return { error: "User not found" };
    }

    const scope = await resolveReadScope(ctx, authUserId, user, {
      teamId: args.team_id,
      allTeams: args.all_teams,
    });
    if ("error" in scope) return { error: scope.error };

    const perMemberLimit = clampInt(args.per_member_limit, 1, 50, 20);
    const effectiveTeamIdSet = new Set(
      scope.teamIds.map((id) => id.toString()),
    );
    const meKey = authUserId.toString();

    const candidates = [
      user,
      ...scope.teamUsers.filter(
        (u) =>
          u._id.toString() !== meKey &&
          (u.activity_visibility || "detailed") !== "hidden",
      ),
    ];
    let members = candidates;
    if (args.member_names && args.member_names.length > 0) {
      const matches = (u: Doc<"users">, needle: string) =>
        (u.name?.toLowerCase() || "").includes(needle) ||
        (u.email?.toLowerCase() || "").includes(needle);
      const picked = new Map<string, Doc<"users">>();
      for (const raw of args.member_names) {
        const needle = raw.trim().toLowerCase();
        if (!needle) continue;
        const hits = candidates.filter((u) => matches(u, needle));
        if (hits.length === 0) {
          return { error: `No team member found matching "${raw}"` };
        }
        for (const hit of hits) picked.set(hit._id.toString(), hit);
      }
      members = candidates.filter((u) => picked.has(u._id.toString()));
    }

    const ownInScope = (conv: FeedConversation) => {
      if (!scope.ownTeamId) return true;
      const convTeamId = conv.team_id?.toString();
      return !!convTeamId && effectiveTeamIdSet.has(convTeamId);
    };
    const inScope = (member: Doc<"users">, conv: FeedConversation) =>
      member._id.toString() === meKey
        ? ownInScope(conv)
        : scope.isVisible(conv);

    const classifier = cliSessionClassifier(ctx, Date.now());
    const scanSize = Math.min(
      perMemberLimit * TEAM_FEED_SCAN_FACTOR,
      TEAM_FEED_SCAN_MAX,
    );
    const grouped: Array<{
      member: Doc<"users">;
      conversations: FeedConversation[];
      statuses: Array<string | undefined>;
    }> = [];
    for (const member of members) {
      const recent = await ctx.db
        .query("conversations")
        .withIndex("by_user_updated", (q) => q.eq("user_id", member._id))
        .order("desc")
        .take(scanSize);
      const conversations: FeedConversation[] = [];
      const statuses: Array<string | undefined> = [];
      for (const conv of recent) {
        if (conversations.length >= perMemberLimit) break;
        if (!inScope(member, conv)) continue;
        const facts = await classifier.managedFor(conv);
        if (args.live_only && !classifier.isLiveManaged(facts)) continue;
        conversations.push(conv);
        statuses.push(facts.session?.agent_status);
      }
      grouped.push({ member, conversations, statuses });
    }

    const etag = etagOf({
      me: meKey,
      members: grouped.map(({ member, conversations, statuses }) => [
        member._id,
        member.name ?? member.email ?? null,
        conversations.map((conv, i) =>
          sessionEtagParts(conv, { agent_status: statuses[i] }),
        ),
      ]),
    });
    if (args.if_none_match !== undefined && args.if_none_match === etag) {
      return { unchanged: true as const, etag, me_user_id: meKey };
    }

    const flat = grouped.flatMap((group) => group.conversations);
    const rows = await buildFeedRows(ctx, {
      scope,
      user,
      authUserId,
      classifier,
      conversations: flat,
    });
    const by_member: Record<
      string,
      { user_id: string; name: string; sessions: FeedRow[] }
    > = {};
    let offset = 0;
    for (const { member, conversations } of grouped) {
      const key = member._id.toString();
      by_member[key] = {
        user_id: key,
        name: member.name || member.email || "",
        sessions: rows.slice(offset, offset + conversations.length),
      };
      offset += conversations.length;
    }

    return { unchanged: false as const, etag, me_user_id: meKey, by_member };
  },
});

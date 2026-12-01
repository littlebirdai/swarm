export type NestingRefusalKind =
  | "depth"
  | "tree"
  | "machine"
  | "device"
  | "tree-busy"
  | "owner";

export type FetchLike = (
  input: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<Response>;

export function isNestingRefusalError(
  message: string | null | undefined,
): NestingRefusalKind | null {
  if (!message) return null;
  if (message.includes("SESSION_NESTING_DEPTH_LIMIT")) return "depth";
  if (message.includes("SESSION_NESTING_TREE_LIMIT")) return "tree";
  if (message.includes("SESSION_NESTING_MACHINE_LIMIT")) return "machine";
  if (message.includes("SESSION_NESTING_NO_DEVICE")) return "device";
  if (message.includes("SESSION_NESTING_TREE_BUSY")) return "tree-busy";
  if (message.includes("SESSION_NESTING_OWNER")) return "owner";
  return null;
}

export async function reportNestingRefusal(opts: {
  siteUrl: string;
  authToken?: string | null;
  childSession?: string | null;
  reason: string;
  prompt?: string;
  fetchFn?: FetchLike;
}): Promise<{
  reported: boolean;
  kind: NestingRefusalKind | null;
  parentConversationId?: string;
}> {
  const kind = isNestingRefusalError(opts.reason);
  if (!kind || !opts.childSession || !opts.authToken) {
    return { reported: false, kind };
  }
  const doFetch = opts.fetchFn ?? fetch;
  try {
    const resp = await doFetch(`${opts.siteUrl}/cli/nesting/refusal`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_token: opts.authToken,
        child_session: opts.childSession,
        reason: opts.reason,
        ...(opts.prompt ? { requested_prompt: opts.prompt } : {}),
      }),
    });
    if (!resp.ok) return { reported: false, kind };
    const data = (await resp.json().catch(() => ({}))) as {
      reported?: boolean;
      parent_conversation_id?: string;
    };
    return {
      reported: data.reported === true,
      kind,
      ...(data.parent_conversation_id
        ? { parentConversationId: data.parent_conversation_id }
        : {}),
    };
  } catch {
    return { reported: false, kind };
  }
}

export async function handleFailedSpawnResponse(opts: {
  resp: Response;
  siteUrl: string;
  authToken?: string | null;
  parentSession?: string | null;
  prompt: string;
  promptLabel: string;
  fetchFn?: FetchLike;
}): Promise<never> {
  const body = (await opts.resp
    .json()
    .catch(() => ({ error: `HTTP ${opts.resp.status}` }))) as {
    error?: string;
  };
  const reason = body.error || opts.resp.statusText;
  if (opts.parentSession) {
    await reportNestingRefusal({
      siteUrl: opts.siteUrl,
      authToken: opts.authToken,
      childSession: opts.parentSession,
      reason,
      prompt: opts.prompt,
      fetchFn: opts.fetchFn,
    });
  }
  console.error(`Spawn failed for "${opts.promptLabel}": ${reason}`);
  process.exit(1);
}

import { parsePromptAnswer } from "@codecast/edge-contract";
import type { EdgeJson, PromptOpened } from "@codecast/edge-contract";
import { withoutSecrets } from "@codecast/secrets/secretShapes";
import type { Permission } from "./acp-schema";

function displayText(text: string | null | undefined, limit: number) {
  return text
    ? withoutSecrets(text)
        .replace(/[\r\n\u0085\u2028\u2029]+/gu, " ")
        .trim()
        .slice(0, limit)
        .trimEnd() || undefined
    : undefined;
}

function* uniqueChoices(options: typeof Permission.Type.options) {
  const ids = new Set<string>();
  for (const option of options) {
    const id = option.optionId;
    if (!id.trim() || ids.has(id)) continue;
    ids.add(id);
    yield option;
  }
}

export function permissionDisplay({
  options,
  toolCall,
}: typeof Permission.Type) {
  const offered: NonNullable<PromptOpened["options"]> = [];
  for (const { optionId: id, name, kind } of uniqueChoices(options)) {
    if (id.length > 128 || (kind !== "allow_once" && kind !== "reject_once"))
      continue;
    offered.push({
      id,
      label: displayText(name, 128) ?? `Option ${offered.length + 1}`,
      kind,
    });
    if (offered.length === 16) break;
  }
  const toolCallId = toolCall?.toolCallId;
  const name = displayText(toolCall?.title, 128);
  const summary = displayText(toolCall?.title, 500);
  return {
    ...(toolCallId?.trim() && toolCallId.length <= 256
      ? { tool_call_id: toolCallId }
      : {}),
    ...(name ? { tool_name: name } : {}),
    ...(summary ? { summary } : {}),
    ...(offered.length ? { options: offered } : {}),
  };
}

export function permissionChoice(
  answer: EdgeJson,
  options: typeof Permission.Type.options,
  offered: PromptOpened["options"],
): { optionId: string | null; answer: EdgeJson } | undefined {
  const decoded = parsePromptAnswer(answer);
  if (!decoded.ok) return undefined;
  const selected = decoded.value;
  if (selected.type === "cancel") return { optionId: null, answer };
  const choices = [...uniqueChoices(options)];
  const deny =
    choices.find(({ kind }) => kind === "reject_once")?.optionId ?? null;
  if (selected.type === "option") {
    const match = offered?.find(({ id }) => id === selected.option_id);
    return match
      ? { optionId: match.id, answer }
      : { optionId: deny, answer: { type: "deny" } };
  }
  if (selected.type === "deny") return { optionId: deny, answer };
  if (selected.type !== "allow") return undefined;
  const allow = choices.find(({ kind }) => kind === "allow_once");
  return allow
    ? { optionId: allow.optionId, answer }
    : { optionId: deny, answer: { type: "deny" } };
}

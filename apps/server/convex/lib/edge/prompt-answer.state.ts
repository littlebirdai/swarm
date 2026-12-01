import type { Doc } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";

type Answer = Doc<"edge_prompt_answers">;
type AnswerEvent =
  | {
      kind: "enqueue";
      answer: Omit<Answer, "_id" | "_creationTime" | "finished_at">;
    }
  | { kind: "finish"; answer: Answer; now: number };

export async function transitionPromptAnswer(
  ctx: Pick<MutationCtx, "db">,
  event: AnswerEvent,
) {
  if (event.kind === "enqueue") {
    await ctx.db.insert("edge_prompt_answers", event.answer);
    return true;
  }
  if (event.answer.finished_at !== undefined) return false;
  await ctx.db.patch(event.answer._id, {
    finished_at: event.now,
  });
  return true;
}

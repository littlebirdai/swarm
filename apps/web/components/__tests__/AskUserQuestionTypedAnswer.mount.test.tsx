import { expect, test } from "bun:test";
import { mountWeb } from "../../test-helpers/mountWeb";
import { AskUserQuestionBlock } from "../conversation/blocks/interactive-blocks";
import { typedPollAnswerTexts } from "../../lib/pollPayload";

// Session jx79zqj (2026-11-07): one free-text answer and one option pick, so the
// app declined the menu and typed both. Opened anywhere but the answering
// window, the card read "Closed without an answer" with nothing chosen.
const input = {
  questions: [
    {
      question: "What happens to that portal shortlist?",
      header: "Shortlist",
      options: [
        {
          label: "Remove it too (Recommended)",
          description: "Broker stops linking it.",
        },
        { label: "Keep the page, drop links", description: "Page stays." },
      ],
    },
    {
      question: "How should I handle them?",
      header: "Overlap",
      options: [
        {
          label: "Tell them, I proceed (Recommended)",
          description: "Message both.",
        },
        { label: "Wait for jx7969z first", description: "Hold edits." },
      ],
    },
  ],
};
const rejection =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file).";
const typed =
  "Shortlist: only suggest people actively engaged with us  ·  Overlap: Tell them, I proceed";

async function render(result: {
  tool_use_id: string;
  content: string;
  typed_answer?: string;
}) {
  const web = await mountWeb(
    <AskUserQuestionBlock
      tool={{
        id: "ask1",
        name: "AskUserQuestion",
        input: JSON.stringify(input),
      }}
      result={result}
    />,
  );
  const text = web.container.textContent ?? "";
  await web.close();
  return text;
}

test("a declined card shows the answers typed after it", async () => {
  const [typed_answer] = Object.values(
    typedPollAnswerTexts([
      {
        role: "user",
        content: "",
        tool_results: [{ tool_use_id: "ask1", content: rejection }],
      },
      { role: "user", content: "[Request interrupted by user for tool use]" },
      { role: "user", content: typed },
    ]),
  );
  const text = await render({
    tool_use_id: "ask1",
    content: rejection,
    typed_answer,
  });
  expect(text).not.toContain("Closed without an answer");
  expect(text).toContain("only suggest people actively engaged with us");
});

test("a declined card with nothing typed after it still says so", async () => {
  expect(await render({ tool_use_id: "ask1", content: rejection })).toContain(
    "Closed without an answer",
  );
});

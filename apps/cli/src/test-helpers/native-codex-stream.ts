export function nativeCodexStream(
  index: number,
  item: Record<string, unknown>,
) {
  const pair =
    item.type === "custom_tool_call"
      ? { input: "" }
      : item.type === "function_call"
        ? { arguments: "" }
        : { content: [] };
  const events = [
    {
      type: "response.created",
      response: { id: `response-${index}`, status: "in_progress", output: [] },
    },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item, ...pair, status: "in_progress" },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: `response-${index}`,
        status: "completed",
        output: [item],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    },
  ];
  return new Response(
    events
      .map(
        (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
      )
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

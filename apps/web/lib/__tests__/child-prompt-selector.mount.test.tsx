import { expect, test } from "bun:test";
import { act } from "react";
import { mountWeb } from "../../test-helpers/mountWeb";
import { createChildPromptSelector } from "../../store/child-prompt-index";
import { useInboxStore, useTrackedStore } from "../../store/inboxStore";

test("a child prompt change renders only the card that owns it", async () => {
  const renders = { first: 0, second: 0 };
  const selectors = {
    first: createChildPromptSelector("first"),
    second: createChildPromptSelector("second"),
  };
  function Probe({ id }: { id: keyof typeof selectors }) {
    renders[id]++;
    const select = selectors[id];
    const entry = select(useTrackedStore([select]));
    return <span>{entry?.prompt.title ?? "No prompt"}</span>;
  }
  const now = Date.now();
  const first = { _id: "first", status: "active", updated_at: now };
  const second = { _id: "second", status: "active", updated_at: now };
  const worker = {
    _id: "worker",
    parent_conversation_id: "first",
    status: "active",
    updated_at: now,
    is_subagent: true,
    agent_status: "permission_blocked",
    title: "First prompt",
  };
  const mounted = await mountWeb(
    <>
      <Probe id="first" />
      <Probe id="second" />
    </>,
    {
      setup: () =>
        useInboxStore.setState({ sessions: { first, second, worker } } as any),
    },
  );
  try {
    const before = { ...renders };
    await act(() =>
      useInboxStore.setState({
        sessions: { first: { ...first, title: "Renamed" }, second, worker },
      } as any),
    );
    expect(renders).toEqual(before);
    await act(() =>
      useInboxStore.setState({
        sessions: {
          first,
          second,
          worker: { ...worker, title: "Changed prompt" },
        },
      } as any),
    );
    expect(renders).toEqual({ first: before.first + 1, second: before.second });
  } finally {
    await mounted.close();
  }
});

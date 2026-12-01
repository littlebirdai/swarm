import { expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createContext, useContext, useEffect } from "react";
import { act, create } from "react-test-renderer";
import { useInboxStore } from "@codecast/web/store/inboxStore";
import { createFocusedScopeViewHooks } from "./focused-scope-view";

const Focused = createContext(false);
const hooks = createFocusedScopeViewHooks(function useFocusEffect(effect) {
  const focused = useContext(Focused);
  useEffect(() => (focused ? effect() : undefined), [focused, effect]);
});
const channel = "c".repeat(32);
const targets = () => Object.values(useInboxStore.getState().scopeViewTargets);

function Detail() {
  hooks.useFocusedScopeViewTarget("doc", "doc");
  return null;
}

function Chat({
  enabled,
  unavailable,
}: {
  enabled: boolean;
  unavailable: boolean;
}) {
  hooks.useFocusedChatScopeViewTarget(channel, enabled, unavailable);
  return null;
}

test("native views hold targets on focus, release on blur, and refuse a disabled or unavailable chat feed", () => {
  const previousAct = Reflect.get(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  const prior = useInboxStore.getState();
  const consoleError = console.error;
  const log = spyOn(console, "error").mockImplementation((...args) => {
    if (!String(args[0]).includes("react-test-renderer is deprecated"))
      consoleError(...args);
  });
  let root: ReturnType<typeof create> | undefined;
  try {
    useInboxStore.setState({
      currentUser: { _id: "viewer" },
      teams: [{ _id: "team", features: { chat: true } }],
      chatChannels: { [channel]: { _id: channel, workspace: "team:team" } },
      scopeViewTargets: {},
    } as any);
    act(() => {
      root = create(
        <Focused.Provider value>
          <Detail />
        </Focused.Provider>,
      );
    });
    expect(targets()).toEqual([[{ kind: "doc", id: "doc" }]]);
    act(() =>
      root!.update(
        <Focused.Provider value={false}>
          <Detail />
        </Focused.Provider>,
      ),
    );
    expect(targets()).toEqual([]);
    act(() =>
      root!.update(
        <Focused.Provider value>
          <Chat enabled unavailable={false} />
        </Focused.Provider>,
      ),
    );
    expect(targets()).toEqual([[{ kind: "channel", id: channel }]]);
    act(() =>
      root!.update(
        <Focused.Provider value>
          <Chat enabled={false} unavailable={false} />
        </Focused.Provider>,
      ),
    );
    expect(targets()).toEqual([]);
    act(() =>
      root!.update(
        <Focused.Provider value>
          <Chat enabled unavailable />
        </Focused.Provider>,
      ),
    );
    expect(targets()).toEqual([]);
  } finally {
    if (root) act(() => root!.unmount());
    useInboxStore.setState(prior, true);
    log.mockRestore();
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", previousAct);
  }
});

test("the native router binds the focus effect and both chat screens pass feed availability", () => {
  const file = (relative: string) =>
    readFileSync(new URL(relative, import.meta.url), "utf8");
  expect(file("./use-focused-scope-view-target.ts")).toContain(
    "createFocusedScopeViewHooks(useFocusEffect)",
  );
  expect(file("../app/chat/[id].tsx")).toContain(
    "useFocusedChatScopeViewTarget(channelId, chatOn, feed.unavailable)",
  );
  expect(file("../app/chat/thread/[id].tsx")).toContain(
    "useFocusedChatScopeViewTarget(channelId, chatOn, thread.unavailable)",
  );
});

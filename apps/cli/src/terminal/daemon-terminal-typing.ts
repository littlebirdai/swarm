import { ConvexClient, ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { recoveringWebSocket } from "@codecast/network";
import { deviceId } from "../remote/device.js";
import {
  startTerminalTyping,
  type TerminalTypingTransport,
  type TypingBinding,
} from "./terminal-typing.js";
import { resolveTypingPane, writeTypingPane } from "./tmux-typing-pane.js";

type Credential = { api_token: string; device_id: string };
type ReportArgs = Parameters<TerminalTypingTransport["report"]>[0];
type PollArgs = Parameters<TerminalTypingTransport["poll"]>[0];

const reportPane = makeFunctionReference<
  "mutation",
  Credential & ReportArgs,
  Awaited<ReturnType<TerminalTypingTransport["report"]>>
>("terminalInput:cliReportPane");
const pollPane = makeFunctionReference<
  "mutation",
  Credential & PollArgs,
  Awaited<ReturnType<TerminalTypingTransport["poll"]>>
>("terminalInput:cliPoll");
const typingTargets = makeFunctionReference<"query", Credential, string[]>(
  "terminalInput:cliTypingTargets",
);
const typingBindings = makeFunctionReference<
  "query",
  Credential & { conversation_ids: string[] },
  TypingBinding[]
>("terminalInput:cliTypingBindings");

export function startDaemonTerminalTyping(
  convexUrl: string,
  apiToken: string | undefined,
  observe: (target: string, bytes: ArrayLike<number>) => void,
) {
  if (!apiToken) return;
  const fetchTyping = Object.assign(
    (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      const timeout = AbortSignal.timeout(3500);
      const caller =
        init?.signal ?? (input instanceof Request ? input.signal : undefined);
      return fetch(input, {
        ...init,
        signal: caller ? AbortSignal.any([caller, timeout]) : timeout,
      });
    },
    { preconnect: fetch.preconnect },
  );
  const client = new ConvexHttpClient(convexUrl, {
    fetch: fetchTyping,
  });
  const credential = { api_token: apiToken, device_id: deviceId() };
  const live = new ConvexClient(convexUrl, {
    unsavedChangesWarning: false,
    webSocketConstructor: recoveringWebSocket({ completeMissingClose: true }),
  });
  const stop = startTerminalTyping({
    targets: (onChange) =>
      live.onUpdate(typingTargets, credential, onChange, () => {}),
    bindings: (conversation_ids) =>
      client.query(typingBindings, { ...credential, conversation_ids }),
    report: (args) =>
      client.mutation(
        reportPane,
        { ...credential, ...args },
        { skipQueue: true },
      ),
    poll: (args) =>
      client.mutation(
        pollPane,
        { ...credential, ...args },
        { skipQueue: true },
      ),
    resolve: resolveTypingPane,
    async write(target, pane, bytes) {
      const written = await writeTypingPane(target, pane, bytes);
      if (written) observe(target, bytes);
      return written;
    },
  });
  return async () => {
    await stop();
    await live.close();
  };
}

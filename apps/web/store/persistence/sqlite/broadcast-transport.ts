import type { ChannelTransport } from "./protocol";

export function browserChannels(): ChannelTransport {
  return {
    open(name, receive) {
      const channel = new BroadcastChannel(name);
      channel.onmessage = (event) => receive(event.data);
      return {
        post: (data) => channel.postMessage(data),
        close: () => channel.close(),
      };
    },
  };
}

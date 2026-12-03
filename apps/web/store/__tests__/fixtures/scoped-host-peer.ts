import { scopedHostChannel } from "../../desktop-panel-transport";
import { replicationTransport } from "../../storage-transport";

export function scopedHostPeer(name: string, hostId: string) {
  const base = replicationTransport(name, hostId);
  const scoped = scopedHostChannel(name, hostId, base.channel);
  scoped.activate();
  return {
    channel: scoped.channel,
    serveDemand: scoped.serveDemand,
    close() {
      scoped.close();
      base.close();
    },
  };
}

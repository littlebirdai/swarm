import type { ExtHostClient, HostGrant } from "@codecast/ext-host";

export type ModStart = {
  name: string;
  source: string;
  grant: HostGrant;
  init: unknown;
};

export type ModStarted = { pid?: number; answer: unknown };

type LifecycleHost = Pick<
  ExtHostClient,
  "install" | "start" | "invoke" | "uninstall"
>;

export function createModLifecycle(host: LifecycleHost) {
  const current = new Map<string, symbol>();
  const chains = new Map<string, Promise<void>>();

  const serial = <T>(name: string, step: () => Promise<T>): Promise<T> => {
    const next = (chains.get(name) ?? Promise.resolve()).then(step);
    const settled = next.then(
      () => {},
      () => {},
    );
    chains.set(name, settled);
    void settled.then(() => {
      if (chains.get(name) === settled) chains.delete(name);
    });
    return next;
  };

  const uninstall = (name: string) =>
    host.uninstall(name).then(
      () => {},
      () => {},
    );

  return {
    start(spec: ModStart): Promise<ModStarted | null> {
      const token = Symbol(spec.name);
      current.set(spec.name, token);
      const live = () => current.get(spec.name) === token;
      return serial(spec.name, async () => {
        if (!live()) return null;
        try {
          await host.install({
            id: spec.name,
            source: spec.source,
            grant: spec.grant,
          });
          if (!live()) return (await uninstall(spec.name), null);
          const started = await host.start(spec.name);
          if (!live()) return (await uninstall(spec.name), null);
          const answer = await host.invoke(spec.name, "init", spec.init);
          if (!live()) return (await uninstall(spec.name), null);
          return { pid: started.pid, answer };
        } catch (err) {
          await uninstall(spec.name);
          if (!live()) return null;
          current.delete(spec.name);
          throw err;
        }
      });
    },
    stop(name: string): Promise<void> {
      current.delete(name);
      return serial(name, () => uninstall(name));
    },
    async settled(): Promise<void> {
      await Promise.all([...chains.values()]);
    },
  };
}

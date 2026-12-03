export function fakeHost(
  deps: Record<string, unknown>,
  getters: readonly string[] = [],
): unknown {
  return new Proxy(
    {},
    {
      get(_target, key) {
        if (typeof key !== "string") return undefined;
        if (getters.includes(key)) return () => deps[key];
        const setterOf = /^set([A-Z].*)$/.exec(key)?.[1];
        if (setterOf) {
          const name = setterOf[0]!.toLowerCase() + setterOf.slice(1);
          if (name in deps)
            return (value: unknown) => {
              deps[name] = value;
            };
        }
        if (!(key in deps)) throw new Error(`fake host has no ${key}`);
        const value = deps[key];
        return typeof value === "function" ? value : () => deps[key];
      },
    },
  );
}

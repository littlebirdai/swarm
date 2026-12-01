export function stripScopeCursors(value: unknown): unknown {
  return value && typeof value === "object"
    ? Object.fromEntries(
        Object.entries(value).filter(([key]) => !key.startsWith("synclog:v1:")),
      )
    : value;
}

export function permissionActionKeys(permission: string): string[] {
  const key = permission.trim().toLowerCase();
  if (!key.startsWith("mcp__")) return key === "*" ? ["*"] : [key, "*"];
  const separator = key.indexOf("__", "mcp__".length);
  const server = separator > "mcp__".length ? key.slice(0, separator) : key;
  return separator > "mcp__".length
    ? [key, server, "mcp", "*"]
    : [key, "mcp", "*"];
}

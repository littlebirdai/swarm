import { useInboxStore } from "../../store/inboxStore";

/** The most one mod may keep in $.state on a device. */
const STATE_CAP = 200_000;

function stateKey(modId: string): string {
  const uid = String(
    (useInboxStore.getState() as any).currentUser?._id ?? "anon",
  );
  return `codecast-mod-state:${uid}:${modId}`;
}
export function readState(modId: string): Record<string, unknown> {
  try {
    return JSON.parse(localStorage.getItem(stateKey(modId)) || "{}");
  } catch {
    return {};
  }
}
/** Returns whether the stored value changed. Refuses a write that would take the mod past its cap. */
export function writeState(
  modId: string,
  key: string,
  value: unknown,
): boolean {
  const all = readState(modId);
  if (JSON.stringify(all[key] ?? null) === JSON.stringify(value ?? null))
    return false;
  if (value === undefined || value === null) delete all[key];
  else all[key] = value;
  const text = JSON.stringify(all);
  if (text.length > STATE_CAP)
    throw new Error(
      `a mod keeps at most ${STATE_CAP / 1000} KB in $.state on a device`,
    );
  localStorage.setItem(stateKey(modId), text);
  return true;
}

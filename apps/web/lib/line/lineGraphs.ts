export * from "@codecast/client-models/line/line-graphs";

const LAST_PROCESS_KEY = "line.lastProcess";
/** The process the person last picked on this device; null when none, or storage is closed. */
export function readLastProcess(): string | null {
  try {
    return localStorage.getItem(LAST_PROCESS_KEY);
  } catch {
    return null;
  }
}
export function rememberProcess(key: string) {
  try {
    localStorage.setItem(LAST_PROCESS_KEY, key);
  } catch {
    /* private mode */
  }
}

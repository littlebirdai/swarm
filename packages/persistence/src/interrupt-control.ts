export function isInterruptControlMessage(
  raw: string | null | undefined,
): boolean {
  return /^(?:\[Request (?:interrupted|cancelled)|<turn_aborted>)/.test(
    raw?.trimStart() ?? "",
  );
}

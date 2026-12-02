const encoder = new TextEncoder();

export async function terminalPaneHub(
  ownerId: string,
  deviceId: string,
  target: string,
): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      encoder.encode(`${ownerId}\n${deviceId}\n${target}`),
    ),
  );
  let hex = "";
  for (const byte of digest.subarray(0, 24))
    hex += byte.toString(16).padStart(2, "0");
  return `pane_${hex}`;
}

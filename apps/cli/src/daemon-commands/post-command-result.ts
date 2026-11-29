export async function postCommandResult(
  siteUrl: string,
  apiToken: string,
  commandId: string,
  result?: string,
  error?: string,
  bootId?: string,
): Promise<void> {
  const response = await fetch(`${siteUrl}/cli/command-result`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      api_token: apiToken,
      command_id: commandId,
      result,
      error,
      boot_id: bootId,
    }),
  });
  if (!response.ok)
    throw new Error(`command result not accepted: HTTP ${response.status}`);
}

import { lookup } from "node:dns/promises";
import { internalAddressRefusal } from "@codecast/network/internalHost";

export type HostLookup = (hostname: string) => Promise<readonly string[]>;

export type GuardedFetchInit = {
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body?: string;
  readonly redirect: "manual";
  readonly signal: AbortSignal;
};

export type GuardedFetch = (
  url: string,
  init: GuardedFetchInit,
) => Promise<Response>;

export type GuardedResponse = {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: string;
};

export const systemLookup: HostLookup = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map(
    (entry) => entry.address,
  );

export class NetRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NetRefusedError";
  }
}

export async function refuseInternalAddresses(
  url: string,
  resolve: HostLookup,
): Promise<void> {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  let addresses: readonly string[];
  try {
    addresses = await resolve(host);
  } catch {
    throw new NetRefusedError(`Could not resolve ${host}`);
  }
  if (addresses.length === 0)
    throw new NetRefusedError(`Could not resolve ${host}`);
  for (const address of addresses) {
    const refusal = internalAddressRefusal(address);
    if (refusal !== null)
      throw new NetRefusedError(`Refused ${host}: resolves to ${refusal}`);
  }
}

export async function readBodyCapped(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new NetRefusedError(`Response body exceeded ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

export async function guardedFetch(options: {
  readonly url: string;
  readonly init: GuardedFetchInit;
  readonly fetch: GuardedFetch;
  readonly lookup: HostLookup;
  readonly maxBodyBytes: number;
  readonly allowInternal?: boolean;
}): Promise<GuardedResponse> {
  if (!options.allowInternal)
    await refuseInternalAddresses(options.url, options.lookup);
  options.init.signal.throwIfAborted();
  const response = await options.fetch(options.url, options.init);
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    throw new NetRefusedError(
      `Redirect responses are refused (status ${response.status})`,
    );
  }
  const body = await readBodyCapped(response, options.maxBodyBytes);
  return {
    status: response.status,
    headers: Object.fromEntries(response.headers.entries()),
    body: new TextDecoder().decode(body),
  };
}

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

export function validHeaderName(name: string): boolean {
  return HEADER_NAME.test(name);
}

export function validHeaderValue(value: string): boolean {
  return !/[\r\n\0]/.test(value);
}

export function setHeader(
  headers: Record<string, string>,
  name: string,
  value: string,
): void {
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers))
    if (key.toLowerCase() === lower) delete headers[key];
  headers[name] = value;
}

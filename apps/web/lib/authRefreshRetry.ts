import {
  installRefreshRetry as installPlatformRefreshRetry,
  isRefreshInTransit as isPlatformRefreshInTransit,
  retryRefreshInTransit as retryPlatformRefreshInTransit,
  type FetchToken,
  type RefreshAuthClient,
} from "@platform/auth/web";

const options = { inTransitFlag: "codecastInTransit" };

export function isRefreshInTransit(error: unknown): boolean {
  return isPlatformRefreshInTransit(error, options);
}

export function retryRefreshInTransit(
  fetchToken: FetchToken,
  signal: AbortSignal,
): FetchToken {
  return retryPlatformRefreshInTransit(fetchToken, signal, options);
}

export function installRefreshRetry<C extends RefreshAuthClient>(client: C): C {
  return installPlatformRefreshRetry(client, options);
}

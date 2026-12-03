export declare const BANNER_COOLDOWN_MS: number;
export declare const BANNER_COOLDOWN_KEYS: number;
export declare const BANNER_GRACE_MS: number;

export type BannerRequest = {
  route?: string;
  conversationId?: string;
  kind?: string;
  force?: boolean;
};

export type BannerVerdict = { shown: boolean; reason?: string };

export declare function bannerRank(kind?: string | null): number;

export declare function notificationRoute(
  data: BannerRequest | null | undefined,
): string | null;

export declare function bannerEntity(
  path: string | null | undefined,
): string | null;

export declare function showsBannerEntity(
  active: string | null | undefined,
  route?: string | null,
): boolean;

export type BannerGateOptions<View, Payload> = {
  deliver?: (payload: Payload) => void;
  shows?: (view: View, route: string) => boolean;
  claim?: (payload: Payload) => boolean;
  now?: () => number;
  cooldownMs?: number;
  cooldownKeys?: number;
  graceMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (id: unknown) => void;
};

export declare class BannerGate<View, Payload = BannerRequest> {
  constructor(options?: BannerGateOptions<View, Payload>);
  readonly cooldown: Map<string, number>;
  readonly held: Map<
    string,
    { timer: unknown; resolve: (verdict: BannerVerdict) => void }
  >;
  admit(
    view: View,
    data: BannerRequest | null | undefined,
    payload?: Payload,
  ): BannerVerdict | Promise<BannerVerdict>;
  cooling(key: string): boolean;
}

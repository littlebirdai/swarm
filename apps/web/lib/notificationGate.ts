// Whether an OS banner goes up in a plain browser tab (ct-49551).
//
// On the desktop the shell owns this decision — it is the one process that sees
// every window. A browser tab has no shell, so it applies the same three rules
// to itself. Both sides run the one policy in @codecast/desktop-contract/
// banner-gate; this tab only says what "already on screen" means for it.
//
//   1. Stay silent only when this tab has focus AND already shows what the
//      banner is about. The old rule dropped every banner while the tab had
//      focus, so a session finishing in a conversation you were not reading
//      said nothing at all.
//   2. One banner per conversation per 5 s, bounded to 50 keys.
//   3. Hold anything that is not a completion for 250 ms, so a completion
//      arriving in the same burst is the one that fires.
import {
  BannerGate,
  bannerEntity,
  bannerRank,
  showsBannerEntity,
  type BannerGateOptions,
  type BannerRequest,
  type BannerVerdict,
} from "@codecast/desktop-contract/banner-gate";

export { bannerEntity, bannerRank, showsBannerEntity };
export type { BannerRequest, BannerVerdict };

/** What the tab shows right now, as reported by reportDesktopWindowState. */
export type BannerView = { focused: boolean; active: string | null };

export class BrowserBannerGate extends BannerGate<BannerView> {
  constructor(
    opts: Pick<
      BannerGateOptions<BannerView, BannerRequest>,
      "now" | "graceMs" | "setTimer" | "clearTimer"
    > = {},
  ) {
    super({
      ...opts,
      shows: (view, route) =>
        view.focused && showsBannerEntity(view.active, route),
    });
  }
}

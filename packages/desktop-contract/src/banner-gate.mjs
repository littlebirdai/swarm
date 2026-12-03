export const BANNER_COOLDOWN_MS = 5_000;
export const BANNER_COOLDOWN_KEYS = 50;
export const BANNER_GRACE_MS = 250;

const COMPLETION_KINDS = new Set(["done"]);

export function bannerRank(kind) {
  return COMPLETION_KINDS.has(String(kind || "")) ? 1 : 0;
}

export function notificationRoute(data) {
  if (!data) return null;
  return (
    data.route ||
    (data.conversationId ? `/conversation/${data.conversationId}` : null)
  );
}

export function bannerEntity(path) {
  if (!path) return null;
  const stripped = path.split(/[?#]/)[0].replace(/\/+$/, "");
  return stripped.split("/").filter(Boolean).length >= 2 ? stripped : null;
}

export function showsBannerEntity(active, route) {
  const target = bannerEntity(route);
  return !!target && bannerEntity(active) === target;
}

export class BannerGate {
  #deliver;
  #shows;
  #claim;
  #now;
  #cooldownMs;
  #cooldownKeys;
  #graceMs;
  #setTimer;
  #clearTimer;

  constructor({
    deliver = () => {},
    shows = () => false,
    claim = () => true,
    now = () => Date.now(),
    cooldownMs = BANNER_COOLDOWN_MS,
    cooldownKeys = BANNER_COOLDOWN_KEYS,
    graceMs = BANNER_GRACE_MS,
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (id) => clearTimeout(id),
  } = {}) {
    this.#deliver = deliver;
    this.#shows = shows;
    this.#claim = claim;
    this.#now = now;
    this.#cooldownMs = cooldownMs;
    this.#cooldownKeys = cooldownKeys;
    this.#graceMs = graceMs;
    this.#setTimer = setTimer;
    this.#clearTimer = clearTimer;
    this.cooldown = new Map();
    this.held = new Map();
  }

  admit(view, data, payload = data) {
    const req = data || {};
    const force = req.force === true;
    const route = notificationRoute(req);
    if (!force && route && this.#shows(view, route))
      return { shown: false, reason: "focused-active" };
    if (!this.#claim(payload)) return { shown: false, reason: "duplicate" };

    const key = req.conversationId
      ? `conversation:${req.conversationId}`
      : null;
    if (force || !key) return this.#fire(payload, null);

    if (bannerRank(req.kind) > 0) {
      this.#release(key, { shown: false, reason: "superseded" });
      return this.#fire(payload, key);
    }
    if (this.held.has(key)) return { shown: false, reason: "burst" };
    if (this.cooling(key)) return { shown: false, reason: "cooldown" };
    return new Promise((resolve) => {
      const timer = this.#setTimer(() => {
        this.held.delete(key);
        resolve(this.#fire(payload, key));
      }, this.#graceMs);
      this.held.set(key, { timer, resolve });
    });
  }

  cooling(key) {
    const at = this.cooldown.get(key);
    return at !== undefined && this.#now() - at <= this.#cooldownMs;
  }

  #release(key, result) {
    const held = this.held.get(key);
    if (!held) return;
    this.held.delete(key);
    this.#clearTimer(held.timer);
    held.resolve(result);
  }

  #fire(payload, key) {
    if (key) {
      if (this.cooling(key)) return { shown: false, reason: "cooldown" };
      this.cooldown.delete(key);
      this.cooldown.set(key, this.#now());
      while (this.cooldown.size > this.#cooldownKeys) {
        const oldest = this.cooldown.keys().next();
        if (oldest.done) break;
        this.cooldown.delete(oldest.value);
      }
    }
    this.#deliver(payload);
    return { shown: true };
  }
}

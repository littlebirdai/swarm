import type { AuthTokenState } from "@platform/auth/web";
import {
  compareEpochOrder,
  parseEpochDirectoryName,
  sameEpoch,
  type CacheEpoch,
  type EpochStore,
} from "./protocol";

export type OwnerRecord = { principal: string | null; accountEpoch: number };
export type AttachedAccount = Pick<
  CacheEpoch,
  "principal" | "accountEpoch" | "generation" | "copyLineage"
>;
export type CacheToken = { principal: string | null; state: AuthTokenState };
export type TokenChange = { previous: string | null; next: string | null };
export class TokenResolveTimeout extends Error {}

export type CacheAuth = {
  read(): CacheToken;
  resolve(): Promise<string | null>;
  snapshot(): string | null;
  check(): void;
  epoch(): number;
  subscribe?(
    listener: (
      type: "tokenHeld" | "tokenReleased" | "tokenChanged",
      source: "own" | "sibling",
      change?: TokenChange,
    ) => void,
  ): () => void;
};

export type OwnerMutation = {
  record: OwnerRecord;
  removeOtherAccounts: boolean;
};
export type CacheOwnerJournal = {
  read(signal: AbortSignal): Promise<OwnerRecord | null>;
  update(
    signal: AbortSignal,
    decide: (record: OwnerRecord | null) => OwnerMutation | null,
    expected?: { record: OwnerRecord | null },
  ): Promise<OwnerRecord | null>;
};
export type EpochDirectories = {
  list(): Promise<readonly string[]>;
  remove(epoch: CacheEpoch): Promise<void>;
};

export type MemoryReason =
  | "opfs"
  | "ownerBusy"
  | "idbUnavailable"
  | "idbBlocked"
  | "epochStore"
  | "schemaNewer"
  | "opfsQuota"
  | "rotationLimit"
  | "panelNoOwner";

export class OwnershipError extends Error {
  constructor(
    readonly reason: MemoryReason | "tokenHold" | "changed" | "restart",
    options?: ErrorOptions,
  ) {
    super(reason, options);
  }
}

export function readEpoch(store: EpochStore) {
  try {
    return store.read();
  } catch {
    throw new OwnershipError("epochStore");
  }
}

export function peekEpoch(store: EpochStore) {
  try {
    return readEpoch(store);
  } catch {
    return null;
  }
}

export function readToken(
  auth: CacheAuth,
  principal: string | null,
  ownUnreadable = false,
) {
  const token = auth.read();
  if (
    token.state === "unparsable" ||
    (token.state === "unreadable" && !ownUnreadable)
  )
    throw new OwnershipError("tokenHold");
  if (token.principal !== principal) throw new OwnershipError("changed");
  return token;
}

export function sameOwner(a: OwnerRecord | null, b: OwnerRecord | null) {
  return a?.accountEpoch === b?.accountEpoch && a?.principal === b?.principal;
}

export function nextOwner(
  principal: string | null,
  owner: OwnerRecord | null,
  stored: CacheEpoch | null,
  schemaVersion: number,
) {
  const accountEpoch =
    Math.max(
      owner?.accountEpoch ?? 0,
      stored && stored.schemaVersion <= schemaVersion ? stored.accountEpoch : 0,
    ) + 1;
  return { principal, accountEpoch };
}

export async function freshEpoch(
  directories: EpochDirectories,
  stored: CacheEpoch | null,
  schemaVersion: number,
  owner: OwnerRecord,
  now: number,
): Promise<CacheEpoch> {
  const { accountEpoch, principal } = owner;
  let generation =
    stored?.schemaVersion === schemaVersion &&
    stored.accountEpoch === accountEpoch
      ? stored.generation
      : 0;
  try {
    for (const name of await directories.list()) {
      const entry = parseEpochDirectoryName(name);
      if (
        entry?.schemaVersion === schemaVersion &&
        entry.accountEpoch === accountEpoch
      )
        generation = Math.max(generation, entry.generation);
    }
  } catch {
    throw new OwnershipError("opfs");
  }
  generation++;
  return {
    schemaVersion,
    accountEpoch,
    principal,
    generation,
    copyLineage: generation,
    updatedAt: now,
  };
}

export function publishEpoch(
  store: EpochStore,
  before: CacheEpoch | null,
  target: CacheEpoch,
  signal: AbortSignal,
  check: () => void,
) {
  check();
  signal.throwIfAborted();
  const current = readEpoch(store);
  if (current && current.schemaVersion > target.schemaVersion)
    throw new OwnershipError("schemaNewer");
  if (
    current &&
    (!before || compareEpochOrder(current, before) >= 0) &&
    !sameEpoch(before, current)
  )
    throw new OwnershipError("restart");
  try {
    if (store.write(target) === false) throw new Error("Epoch write failed");
  } catch {
    throw new OwnershipError("epochStore");
  }
}

export function attachmentChange(
  previous: AttachedAccount | null,
  next: AttachedAccount,
) {
  if (!previous) return "initial";
  if (
    previous.principal !== next.principal ||
    previous.accountEpoch !== next.accountEpoch
  )
    return "account";
  if (previous.generation === next.generation) return "same";
  return previous.copyLineage === next.copyLineage ? "copied" : "refill";
}

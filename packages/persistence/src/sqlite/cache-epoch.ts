export type CacheEpoch = {
  schemaVersion: number;
  accountEpoch: number;
  generation: number;
  principal: string | null;
  copyLineage: number;
  updatedAt: number;
};

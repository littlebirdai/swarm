export type CachedConversation = {
  messages: any[];
  pagination: any;
  latestTimestamp: number;
  userMessages?: any[];
};

export type CachedDocDetailRef = {
  _id: string;
  workspace?: string;
  cachedAt?: number | null;
};

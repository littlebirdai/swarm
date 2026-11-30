type RetryResult = {
  accepted: boolean;
  authExpired: boolean;
  conversationNotFound: boolean;
  retryFromSource: boolean;
};

type Batch = {
  conversation: string;
  turn?: string;
  count: number;
  bytes: number;
  send: () => Promise<RetryResult>;
  onSettled?: (result: RetryResult) => void;
};

const retained: RetryResult = {
  accepted: false,
  authExpired: false,
  conversationNotFound: false,
  retryFromSource: true,
};

export class LiveTranscriptRetries {
  private entries: Batch[] = [];
  private readonly active = new Set<string>();
  private timer?: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(private readonly log: (message: string) => void) {}

  start(): void {
    this.closed = false;
    this.timer ??= setInterval(() => this.retry(), 30_000);
    this.timer.unref();
  }

  async send(batch: Batch): Promise<RetryResult> {
    if (
      this.closed ||
      this.active.has(batch.conversation) ||
      this.entries.some((entry) => entry.conversation === batch.conversation)
    ) {
      this.retain(batch);
      return retained;
    }
    this.active.add(batch.conversation);
    try {
      const result = await batch.send();
      if (result.authExpired || result.conversationNotFound) this.drop(batch);
      else if (result.retryFromSource) this.retain(batch, true);
      else batch.onSettled?.(result);
      return result;
    } finally {
      this.active.delete(batch.conversation);
    }
  }

  retry(): void {
    for (const conversation of new Set(
      this.entries.map((batch) => batch.conversation),
    )) {
      void this.retryConversation(conversation);
    }
  }

  close(): void {
    this.closed = true;
    clearInterval(this.timer);
    this.timer = undefined;
    for (const batch of this.entries) this.drop(batch);
    this.entries = [];
  }

  private drop(batch: Batch): void {
    this.log(
      `Live sync dropped ${batch.count} messages for ${batch.conversation}`,
    );
  }

  private retain(batch: Batch, first = false): void {
    const index = batch.turn
      ? this.entries.findIndex(
          (entry) =>
            entry.conversation === batch.conversation &&
            entry.turn === batch.turn,
        )
      : -1;
    if (first && index >= 0) return;
    const previousBytes = this.entries[index]?.bytes ?? 0;
    if (
      this.closed ||
      (index < 0 && this.entries.length >= 64) ||
      this.entries.reduce(
        (bytes, entry) => bytes + entry.bytes,
        batch.bytes - previousBytes,
      ) >
        16 * 1024 * 1024
    ) {
      this.drop(batch);
      return;
    }
    if (index >= 0) this.entries[index] = batch;
    else if (first) this.entries.unshift(batch);
    else this.entries.push(batch);
  }

  private async retryConversation(conversation: string): Promise<void> {
    if (this.active.has(conversation)) return;
    this.active.add(conversation);
    try {
      for (;;) {
        const entry = this.entries.find(
          (batch) => batch.conversation === conversation,
        );
        if (!entry) return;
        const result = await entry.send();
        if (result.conversationNotFound || result.authExpired) this.drop(entry);
        else if (result.retryFromSource) return;
        else entry.onSettled?.(result);
        this.entries = this.entries.filter((batch) => batch !== entry);
      }
    } catch (error) {
      this.log(`Live sync retry failed for ${conversation}: ${String(error)}`);
    } finally {
      this.active.delete(conversation);
    }
  }
}

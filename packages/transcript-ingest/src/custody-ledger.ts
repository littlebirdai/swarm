export const TRANSCRIPT_RECEIPT_ROWS = 2048;
export const TRANSCRIPT_RECEIPT_BYTES = 8 * 1024 * 1024;
export const TRANSCRIPT_RECEIPT_GLOBAL_ROWS = 65_536;
export const TRANSCRIPT_RECEIPT_GLOBAL_BYTES = 64 * 1024 * 1024;

export type CustodyEntry = {
  key: string;
  signature: string;
  file: string;
  identity: string;
  size: number;
};

export type CustodyReceipt = {
  signature: string;
  file: string;
  identity: string;
  size: number;
  sessionId: string;
  weight: number;
  sourceKey: string;
};

export type CustodyReservation = {
  accept(inputIndexes?: readonly number[]): void;
  release(): void;
};

export type CustodyFileStat = {
  dev: number;
  ino: number;
  birthtimeMs: number;
  size: number;
};

export type CustodyStats = {
  receipts: number;
  reserved: number;
  bytes: number;
};

type Owner = {
  count: number;
  bytes: number;
  reserved: number;
  reservedBytes: number;
};

const receiptKey = (key: string, signature: string) => key + "\0" + signature;

const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

const identityOf = (stat: CustodyFileStat) =>
  JSON.stringify([stat.dev, stat.ino, stat.birthtimeMs]);

type Located = Map<CustodyReceipt, string>;

function index(target: Map<string, Located>, key: string): Located {
  let located = target.get(key);
  if (!located) {
    located = new Map();
    target.set(key, located);
  }
  return located;
}

function unindex(
  target: Map<string, Located>,
  key: string,
  receipt: CustodyReceipt,
): void {
  const located = target.get(key);
  if (!located?.delete(receipt) || located.size) return;
  target.delete(key);
}

export class TranscriptCustodyLedger {
  private readonly accepted = new Map<string, Map<string, CustodyReceipt>>();
  private readonly owners = new Map<string, Owner>();
  private readonly byFile = new Map<string, Located>();
  private readonly bySession = new Map<string, Located>();
  private reserved = 0;
  private count = 0;
  private bytes = 0;
  private reservedBytes = 0;

  constructor(
    private readonly refused: (sessionId: string, kind: string) => void,
    private readonly stat: (file: string) => Promise<CustodyFileStat | null>,
  ) {}

  stats(): CustodyStats {
    return {
      receipts: this.count,
      reserved: this.reserved,
      bytes: this.bytes + this.reservedBytes,
    };
  }

  has(conversationId: string, key: string, signature: string): boolean {
    return !!this.accepted.get(conversationId)?.has(receiptKey(key, signature));
  }

  private remove(conversationId: string, receipt: CustodyReceipt): void {
    const receipts = this.accepted.get(conversationId);
    const key = receiptKey(receipt.sourceKey, receipt.signature);
    if (!receipts || receipts.get(key) !== receipt) return;
    receipts.delete(key);
    if (!receipts.size) this.accepted.delete(conversationId);
    unindex(this.byFile, receipt.file, receipt);
    unindex(this.bySession, receipt.sessionId, receipt);
    this.count--;
    this.bytes -= receipt.weight;
    const owner = this.owners.get(receipt.sessionId)!;
    owner.count--;
    owner.bytes -= receipt.weight;
    if (!owner.count && !owner.reserved) this.owners.delete(receipt.sessionId);
  }

  reserve(
    sessionId: string,
    conversationId: string,
    entries: ReadonlyArray<CustodyEntry | undefined>,
  ): CustodyReservation | null {
    const owner = this.owners.get(sessionId) ?? {
      count: 0,
      bytes: 0,
      reserved: 0,
      reservedBytes: 0,
    };
    const additions = new Map<string, CustodyReceipt>();
    const keys = entries.map((entry) =>
      entry ? receiptKey(entry.key, entry.signature) : undefined,
    );
    for (const entry of entries) {
      if (!entry) continue;
      const key = receiptKey(entry.key, entry.signature);
      if (this.accepted.get(conversationId)?.has(key)) continue;
      additions.set(key, {
        signature: entry.signature,
        file: entry.file,
        identity: entry.identity,
        size: entry.size,
        sessionId,
        sourceKey: entry.key,
        weight:
          2 *
            (key.length +
              entry.file.length +
              entry.identity.length +
              sessionId.length) +
          512,
      });
    }
    const count = additions.size;
    let bytes = 0;
    for (const entry of additions.values()) bytes += entry.weight;
    if (
      owner.count + owner.reserved + count > TRANSCRIPT_RECEIPT_ROWS ||
      owner.bytes + owner.reservedBytes + bytes > TRANSCRIPT_RECEIPT_BYTES ||
      this.count + this.reserved + count > TRANSCRIPT_RECEIPT_GLOBAL_ROWS ||
      this.bytes + this.reservedBytes + bytes > TRANSCRIPT_RECEIPT_GLOBAL_BYTES
    ) {
      this.refused(sessionId, "receipt");
      return null;
    }
    this.owners.set(sessionId, owner);
    owner.reserved += count;
    owner.reservedBytes += bytes;
    this.reserved += count;
    this.reservedBytes += bytes;
    let released = false;
    const acceptKey = (key: string | undefined) => {
      if (released || !key) return;
      const receipt = additions.get(key);
      if (!receipt) return;
      additions.delete(key);
      owner.reserved--;
      owner.reservedBytes -= receipt.weight;
      this.reserved--;
      this.reservedBytes -= receipt.weight;
      let receipts = this.accepted.get(conversationId);
      if (!receipts) {
        receipts = new Map();
        this.accepted.set(conversationId, receipts);
      }
      if (!receipts.has(key)) {
        receipts.set(key, receipt);
        index(this.byFile, receipt.file).set(receipt, conversationId);
        index(this.bySession, sessionId).set(receipt, conversationId);
        owner.count++;
        owner.bytes += receipt.weight;
        this.count++;
        this.bytes += receipt.weight;
      }
    };
    return {
      accept: (inputIndexes) => {
        if (inputIndexes)
          for (const index of inputIndexes) acceptKey(keys[index]);
        else for (const key of [...additions.keys()]) acceptKey(key);
      },
      release: () => {
        if (released) return;
        released = true;
        let remainingBytes = 0;
        for (const entry of additions.values()) remainingBytes += entry.weight;
        owner.reserved -= additions.size;
        owner.reservedBytes -= remainingBytes;
        this.reserved -= additions.size;
        this.reservedBytes -= remainingBytes;
        additions.clear();
        if (!owner.count && !owner.reserved) this.owners.delete(sessionId);
      },
    };
  }

  async prune(file?: string, missingSession?: string): Promise<void> {
    const files = file === undefined ? [...this.byFile.keys()] : [file];
    let checked = 0;
    for (const path of files) {
      const located = this.byFile.get(path);
      if (!located) continue;
      const stat = await this.stat(path);
      const identity = stat ? identityOf(stat) : undefined;
      for (const [receipt, conversationId] of located) {
        if (++checked % 128 === 0) await yieldToLoop();
        if (
          receipt.sessionId === missingSession ||
          !stat ||
          receipt.identity !== identity ||
          stat.size < receipt.size
        )
          this.remove(conversationId, receipt);
      }
    }
  }

  async retireConsumed(
    sessionId: string,
    consumed: ReadonlySet<string>,
  ): Promise<void> {
    const located = this.bySession.get(sessionId);
    if (!located) return;
    let checked = 0;
    for (const [receipt, conversationId] of located) {
      if (consumed.has(receipt.sourceKey)) this.remove(conversationId, receipt);
      if (++checked % 128 === 0) await yieldToLoop();
    }
  }
}

export function encodeLine(message: unknown): string {
  return `${JSON.stringify(message)}\n`;
}

export type LineReader = (chunk: Uint8Array) => boolean;

const NEWLINE = 10;

export function boundedLineReader(
  maxLineBytes: number,
  onLine: (line: string) => void,
  onOverflow: () => void,
): LineReader {
  const decoder = new TextDecoder();
  let pieces: Uint8Array[] = [];
  let pendingBytes = 0;
  let overflowed = false;
  const flush = (tail: Uint8Array) => {
    const total = pendingBytes + tail.byteLength;
    const line = new Uint8Array(total);
    let offset = 0;
    for (const piece of pieces) {
      line.set(piece, offset);
      offset += piece.byteLength;
    }
    line.set(tail, offset);
    pieces = [];
    pendingBytes = 0;
    const text = decoder.decode(line);
    if (text.trim()) onLine(text);
  };
  return (chunk) => {
    if (overflowed) return false;
    let start = 0;
    let index = chunk.indexOf(NEWLINE, start);
    while (index >= 0) {
      if (pendingBytes + (index - start) > maxLineBytes) {
        overflowed = true;
        onOverflow();
        return false;
      }
      flush(chunk.subarray(start, index));
      if (overflowed) return false;
      start = index + 1;
      index = chunk.indexOf(NEWLINE, start);
    }
    const rest = chunk.byteLength - start;
    if (rest > 0) {
      if (pendingBytes + rest > maxLineBytes) {
        overflowed = true;
        pieces = [];
        pendingBytes = 0;
        onOverflow();
        return false;
      }
      pieces.push(chunk.slice(start));
      pendingBytes += rest;
    }
    return true;
  };
}

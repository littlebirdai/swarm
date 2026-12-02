import { expect } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import { boundedLineReader } from "../src/isolation";

const bytes = (text: string) => new TextEncoder().encode(text);

it.effect("splits lines across chunks and decodes multi-byte text", () =>
  Effect.sync(() => {
    const lines: string[] = [];
    const read = boundedLineReader(
      64,
      (line) => lines.push(line),
      () => {
        throw new Error("unexpected overflow");
      },
    );
    const encoded = bytes('{"a":"é"}\n{"b":1}\n');
    for (const byte of encoded) expect(read(new Uint8Array([byte]))).toBe(true);
    expect(lines).toEqual(['{"a":"é"}', '{"b":1}']);
  }),
);

it.effect(
  "a newline-free flood overflows as soon as it passes the byte cap",
  () =>
    Effect.sync(() => {
      let overflows = 0;
      const lines: string[] = [];
      const read = boundedLineReader(
        1024,
        (line) => lines.push(line),
        () => overflows++,
      );
      const chunk = new Uint8Array(300).fill(120);
      expect(read(chunk)).toBe(true);
      expect(read(chunk)).toBe(true);
      expect(read(chunk)).toBe(true);
      expect(read(chunk)).toBe(false);
      expect(overflows).toBe(1);
      expect(read(bytes("\n"))).toBe(false);
      expect(read(chunk)).toBe(false);
      expect(overflows).toBe(1);
      expect(lines).toEqual([]);
    }),
);

it.effect("the cap counts UTF-8 bytes, not characters", () =>
  Effect.sync(() => {
    let overflows = 0;
    const read = boundedLineReader(
      10,
      () => {},
      () => overflows++,
    );
    expect(read(bytes("éééééé"))).toBe(false);
    expect(overflows).toBe(1);
  }),
);

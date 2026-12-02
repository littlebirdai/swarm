import {
  TERMINAL_MAX_PENDING_INPUTS,
  type RelayServerFrame,
} from "@codecast/relay-contract";
import { hubKey } from "./hubs";
import type { Publication } from "./signals";

export type Control = Exclude<RelayServerFrame, { seq: number }>;

type Pending =
  | { control: Control; expiresAt?: number }
  | { publication: Publication; recipientTtl: (now: number) => number };

export class Outbox {
  readonly #pending = new Map<string | number, Pending>();
  #nextControl = 0;
  #inputs = 0;
  readonly #capacity: number;
  readonly #maxInputs: number;

  constructor(capacity: number, maxInputs = TERMINAL_MAX_PENDING_INPUTS) {
    this.#capacity = capacity;
    this.#maxInputs = maxInputs;
  }

  #makeRoom(): boolean {
    if (this.#pending.size < this.#capacity) return true;
    for (const key of this.#pending.keys()) {
      if (typeof key === "string" && !key.startsWith(INPUT)) {
        this.#pending.delete(key);
        return true;
      }
    }
    return false;
  }

  #delete(key: string | number): Pending | undefined {
    const entry = this.#pending.get(key);
    if (entry && typeof key === "string" && key.startsWith(INPUT))
      this.#inputs--;
    this.#pending.delete(key);
    return entry;
  }

  control(control: Control, expiresAt?: number): boolean {
    if (!this.#makeRoom()) return false;
    this.#pending.set(this.#nextControl++, { control, expiresAt });
    return true;
  }

  signal(
    publication: Publication,
    recipientTtl: (now: number) => number,
  ): boolean {
    const { frame } = publication;
    const key = signalKey(frame);
    const input = key.startsWith(INPUT);
    if (input && this.#inputs >= this.#maxInputs) return false;
    this.#delete(key);
    if (!this.#makeRoom()) return false;
    this.#pending.set(key, { publication, recipientTtl });
    if (input) this.#inputs++;
    return true;
  }

  take(): Pending | undefined {
    const item = this.#pending.keys().next();
    if (item.done) return undefined;
    return this.#delete(item.value);
  }

  size(): number {
    return this.#pending.size;
  }

  clear(): void {
    this.#pending.clear();
    this.#inputs = 0;
  }
}

const INPUT = "input|";

function signalKey(frame: Publication["frame"]): string {
  const hub = hubKey(frame.hub);
  switch (frame.type) {
    case "token_delta":
    case "draft_claim":
      return `${frame.connection_id}|${hub}|${frame.type}|${frame.seq}`;
    case "terminal_input":
      return `${INPUT}${frame.connection_id}|${hub}|${frame.seq}`;
    case "terminal_frame":
    case "terminal_clipboard":
      return `${hub}|${frame.type}`;
    default:
      return `${frame.connection_id}|${hub}|${frame.type}`;
  }
}

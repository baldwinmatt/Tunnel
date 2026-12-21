import { GAP_TIMEOUT_MS, RECEIVE_BUFFER_FRAMES } from "./limits.ts";

export class SequenceError extends Error {
  constructor(
    readonly reason: "gap_timeout" | "beyond_buffer",
    message: string,
  ) {
    super(message);
    this.name = "SequenceError";
  }
}

export type Arrival<T> =
  { kind: "delivered"; items: T[] } | { kind: "buffered" } | { kind: "duplicate" };

/**
 * Orders the content frames of one stream in one direction. There is no retransmit, so a gap that outlives
 * the timeout, or a frame too far ahead, fails the stream. Mirrors `Receiver` in `crates/tunnel-proto`.
 * `now` is milliseconds from any epoch the caller keeps consistent.
 */
export class Sequencer<T> {
  private nextExpected = 0;
  private readonly buffered = new Map<number, T>();
  private gapOpenedAt: number | undefined;

  accept(seq: number, item: T, now: number): Arrival<T> {
    this.checkGap(now);
    if (seq < this.nextExpected || this.buffered.has(seq)) return { kind: "duplicate" };
    if (seq - this.nextExpected >= RECEIVE_BUFFER_FRAMES) {
      throw new SequenceError(
        "beyond_buffer",
        `seq ${seq} is too far ahead of expected seq ${this.nextExpected}`,
      );
    }
    this.buffered.set(seq, item);

    const items: T[] = [];
    for (let ready = this.buffered.get(this.nextExpected); ready !== undefined;) {
      items.push(ready);
      this.buffered.delete(this.nextExpected);
      this.nextExpected += 1;
      ready = this.buffered.get(this.nextExpected);
    }

    if (this.buffered.size === 0) {
      this.gapOpenedAt = undefined;
    } else if (items.length > 0 || this.gapOpenedAt === undefined) {
      this.gapOpenedAt = now;
    }
    return items.length > 0 ? { kind: "delivered", items } : { kind: "buffered" };
  }

  /** Callers poll this on their own timer; it is also checked on every arrival. */
  checkGap(now: number): void {
    if (this.gapOpenedAt === undefined || now - this.gapOpenedAt < GAP_TIMEOUT_MS) return;
    throw new SequenceError("gap_timeout", `seq ${this.nextExpected} did not arrive in time`);
  }

  /** When the open gap fails the stream, if there is one. */
  gapDeadline(): number | undefined {
    return this.gapOpenedAt === undefined ? undefined : this.gapOpenedAt + GAP_TIMEOUT_MS;
  }

  /** Seqs missing between the delivered prefix and the earliest buffered item. */
  missingCount(): number {
    if (this.buffered.size === 0) return 0;
    return Math.min(...this.buffered.keys()) - this.nextExpected;
  }
}

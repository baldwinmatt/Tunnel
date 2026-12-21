/** Time is integer microseconds from an epoch the caller keeps, as `Duration` is in the Rust kit. */
export type Micros = number;

export const millis = (n: number): Micros => Math.round(n * 1_000);
export const seconds = (n: number): Micros => Math.round(n * 1_000_000);

/** A hand-advanced clock for scenarios; nothing here sleeps. */
export class FakeClock {
  private current: Micros = 0;

  now(): Micros {
    return this.current;
  }

  advance(by: Micros): void {
    this.current += by;
  }

  /** Time never runs backwards. */
  advanceTo(to: Micros): void {
    this.current = Math.max(this.current, to);
  }
}

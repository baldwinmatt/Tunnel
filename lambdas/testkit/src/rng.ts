const MASK_64 = (1n << 64n) - 1n;

/**
 * SplitMix64, drawing the same numbers as `SplitMix64` in `crates/tunnel-testkit`
 * so a seed means the same faults in both brokers.
 */
export class SplitMix64 {
  private state: bigint;

  constructor(seed: bigint) {
    this.state = seed & MASK_64;
  }

  nextU64(): bigint {
    this.state = (this.state + 0x9e3779b97f4a7c15n) & MASK_64;
    let z = this.state;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK_64;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK_64;
    return z ^ (z >> 31n);
  }

  /** Uniform in [0, 1) with 53 bits of precision. */
  nextUnit(): number {
    return Number(this.nextU64() >> 11n) / 2 ** 53;
  }
}

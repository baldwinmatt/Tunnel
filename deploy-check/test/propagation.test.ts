import { describe, expect, it } from "vitest";
import { secondsUntilRefused, type Clock } from "../lib/propagation.ts";

function fakeClock(): Clock & { elapsed(): number } {
  let now = 1_000_000;
  return {
    now: () => now,
    sleep: async (ms) => void (now += ms),
    elapsed: () => now - 1_000_000,
  };
}

describe("secondsUntilRefused", () => {
  it("reports the whole seconds at which the first refusal was seen", async () => {
    const clock = fakeClock();
    let probes = 0;
    const seconds = await secondsUntilRefused(async () => ++probes === 4, {
      startedAt: 1_000_000,
      everyMs: 5_000,
      timeoutMs: 300_000,
      clock,
    });
    expect(seconds).toBe(15);
  });

  it("is zero when the very first probe is already refused", async () => {
    const seconds = await secondsUntilRefused(async () => true, {
      startedAt: 1_000_000,
      everyMs: 5_000,
      timeoutMs: 60_000,
      clock: fakeClock(),
    });
    expect(seconds).toBe(0);
  });

  it("gives up with undefined once the bound has passed", async () => {
    const clock = fakeClock();
    const seconds = await secondsUntilRefused(async () => false, {
      startedAt: 1_000_000,
      everyMs: 5_000,
      timeoutMs: 20_000,
      clock,
    });
    expect(seconds).toBeUndefined();
    expect(clock.elapsed()).toBeLessThanOrEqual(25_000);
  });
});

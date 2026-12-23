import type { Scheduler } from "../../../lambdas/bridge/src/ports.ts";

/**
 * Protocol time that runs `speedup` times faster than the wall clock, matching the CLI's
 * `Timing::accelerated`. The bridge's 45 s silence deadline then takes `45 / speedup` real seconds.
 */
export function acceleratedScheduler(speedup: number): Scheduler {
  const startedAt = Date.now();
  const startedMonotonic = performance.now();
  return {
    now: () => startedAt + (performance.now() - startedMonotonic) * speedup,
    monotonic: () => performance.now() * speedup,
    after(delayMs, callback) {
      const timer = setTimeout(callback, delayMs / speedup);
      return () => clearTimeout(timer);
    },
  };
}

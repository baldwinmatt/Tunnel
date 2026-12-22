export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/**
 * Seconds from `startedAt` until `refused` first returns true, probing every `everyMs`, or
 * `undefined` once `timeoutMs` has passed without it. Seconds are whole and rounded up: a probe
 * only observes the change at its own instant.
 */
export async function secondsUntilRefused(
  refused: () => Promise<boolean>,
  options: { startedAt: number; everyMs: number; timeoutMs: number; clock?: Clock },
): Promise<number | undefined> {
  const clock = options.clock ?? systemClock;
  const deadline = options.startedAt + options.timeoutMs;
  while (clock.now() <= deadline) {
    if (await refused()) return Math.ceil((clock.now() - options.startedAt) / 1000);
    await clock.sleep(options.everyMs);
  }
  return undefined;
}

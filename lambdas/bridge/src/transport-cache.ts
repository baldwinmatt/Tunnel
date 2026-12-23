import { CLEANUP_TIMEOUT_MS } from "./limits.ts";
import type { BridgeTransport, Scheduler } from "./ports.ts";
import { settleWithin } from "./timers.ts";

/**
 * One MQTT connection per execution environment. A thawed environment may hold a connection IoT Core
 * dropped while it was frozen, so the cache is checked for liveness on every use, not only on `close`.
 */
export function createTransportCache(
  open: () => Promise<BridgeTransport>,
  scheduler: Scheduler,
): (fresh?: boolean) => Promise<BridgeTransport> {
  let cached: Promise<BridgeTransport> | undefined;

  return async (fresh = false) => {
    if (cached) {
      const previous = await cached.catch(() => undefined);
      if (!fresh && previous?.isConnected()) return previous;
      cached = undefined;
      // A half-dead connection may never finish closing, and the Visitor is waiting for its replacement.
      if (previous) await settleWithin(scheduler, CLEANUP_TIMEOUT_MS, previous.close());
    }
    const opening = open();
    cached = opening;
    opening.catch(() => {
      if (cached === opening) cached = undefined;
    });
    return opening;
  };
}

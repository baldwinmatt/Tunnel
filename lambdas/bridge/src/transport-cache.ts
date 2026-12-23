import { CLEANUP_TIMEOUT_MS } from "./limits.ts";
import type { BridgeTransport, Scheduler } from "./ports.ts";
import { settleWithin } from "./timers.ts";

export interface TransportCache {
  connect(fresh?: boolean): Promise<BridgeTransport>;
  /** Closes and forgets the cached connection, waiting no longer than the cleanup budget. */
  release(): Promise<void>;
}

/**
 * One MQTT connection, shared by whoever calls `connect` until `release`. A thawed environment may hold a
 * connection IoT Core dropped while it was frozen, so the cache is checked for liveness on every use.
 */
export function createTransportCache(
  open: () => Promise<BridgeTransport>,
  scheduler: Scheduler,
): TransportCache {
  let cached: Promise<BridgeTransport> | undefined;

  const connect = async (fresh = false) => {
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

  const release = async () => {
    const releasing = cached;
    if (!releasing) return;
    cached = undefined;
    // A connection still opening is closed when it arrives, but the invocation does not wait for it.
    const closing = releasing.then(
      (transport) => transport.close(),
      () => undefined,
    );
    await settleWithin(scheduler, CLEANUP_TIMEOUT_MS, closing);
  };

  return { connect, release };
}

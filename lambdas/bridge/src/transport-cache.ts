import type { BridgeTransport } from "./ports.ts";

/**
 * One MQTT connection per execution environment. A thawed environment may hold a connection IoT Core
 * dropped while it was frozen, so the cache is checked for liveness on every use, not only on `close`.
 */
export function createTransportCache(
  open: () => Promise<BridgeTransport>,
): (fresh?: boolean) => Promise<BridgeTransport> {
  let cached: Promise<BridgeTransport> | undefined;

  return async (fresh = false) => {
    if (cached) {
      const previous = await cached.catch(() => undefined);
      if (!fresh && previous?.isConnected()) return previous;
      cached = undefined;
      // Best effort: a half-dead connection may refuse to close cleanly.
      await previous?.close().catch(() => undefined);
    }
    const opening = open();
    cached = opening;
    opening.catch(() => {
      if (cached === opening) cached = undefined;
    });
    return opening;
  };
}

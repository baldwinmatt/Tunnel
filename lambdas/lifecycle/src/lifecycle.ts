import { parseTunnelClientId } from "./client-id.ts";
import type { LifecycleDeps } from "./ports.ts";

const DISCONNECTED = "disconnected";

/**
 * Handles an IoT presence event. Only a `disconnected` event for a Tunnel client id clears anything, and
 * only the generation that disconnected, so a late event from a displaced CLI does nothing. Anything
 * else is ignored without error: the lease expiry is the backstop for whatever is missed.
 */
export async function handlePresenceEvent(event: unknown, deps: LifecycleDeps): Promise<void> {
  const client = parseDisconnect(event);
  if (!client) {
    deps.log({ event: "presence_ignored" });
    return;
  }
  const cleared = await deps.presence.clearPresence(client.name, client.generation);
  deps.log({ event: cleared ? "presence_cleared" : "presence_stale", tunnel: client.name });
}

function parseDisconnect(event: unknown) {
  if (typeof event !== "object" || event === null) return undefined;
  const { clientId, eventType } = event as Record<string, unknown>;
  if (eventType !== DISCONNECTED || typeof clientId !== "string") return undefined;
  return parseTunnelClientId(clientId);
}

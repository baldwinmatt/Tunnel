const NAME_PATTERN = /^[a-z0-9]([a-z0-9-]{1,30})[a-z0-9]$/;
const GENERATION_LENGTH = 32;
const CLIENT_ID_PATTERN = new RegExp(`^(.+)-([0-9a-f]{${GENERATION_LENGTH}})$`);

export interface TunnelClient {
  name: string;
  generation: string;
}

/**
 * Parses the CLI's MQTT client id `{name}-{generation}` from the end, since names contain hyphens.
 * Anything else (bridge `br_` ids, other principals' ids, hostile input) is not a Tunnel client.
 */
export function parseTunnelClientId(clientId: string): TunnelClient | undefined {
  const match = CLIENT_ID_PATTERN.exec(clientId);
  if (!match) return undefined;
  const [, name, generation] = match;
  if (!name || !generation || !NAME_PATTERN.test(name) || name.startsWith("xn--")) return undefined;
  return { name, generation };
}

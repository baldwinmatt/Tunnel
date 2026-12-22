export interface TunnelPresence {
  generation: string | undefined;
  state: string | undefined;
  leaseExpiresAt: number | undefined;
  visitors: string[];
}

interface AttributeValue {
  S?: string;
  N?: string;
  SS?: string[];
}

/** The DynamoDB key JSON for `aws dynamodb get-item --key`, per `docs/registry-schema.md`. */
export function tunnelKey(name: string): string {
  return JSON.stringify({ pk: { S: `TUNNEL#${name}` } });
}

export function parseTunnelItem(result: unknown): TunnelPresence | undefined {
  const item = (result as { Item?: Record<string, AttributeValue> }).Item;
  if (!item) return undefined;
  return {
    generation: item["generation"]?.S,
    state: item["state"]?.S,
    leaseExpiresAt:
      item["leaseExpiresAt"]?.N === undefined ? undefined : Number(item["leaseExpiresAt"].N),
    visitors: item["visitors"]?.SS ?? [],
  };
}

import {
  BatchGetItemCommand,
  type AttributeValue,
  type BatchGetItemCommandOutput,
} from "@aws-sdk/client-dynamodb";
import type { Registry, TunnelItem } from "./ports.ts";

export interface DynamoReader {
  send(command: BatchGetItemCommand): Promise<BatchGetItemCommandOutput>;
}

const KILL_KEY = "KILL";

/** Reads the Tunnel item and the kill flag as `docs/registry-schema.md` lays them out. */
export function createDynamoRegistry(client: DynamoReader, tableName: string): Registry {
  return {
    async read(name) {
      const output = await client.send(
        new BatchGetItemCommand({
          RequestItems: {
            [tableName]: {
              Keys: [{ pk: { S: `TUNNEL#${name}` } }, { pk: { S: KILL_KEY } }],
              ConsistentRead: true,
            },
          },
        }),
      );
      // A key DynamoDB did not process looks the same as an absent item; the kill flag must never be
      // read as clear because of throttling.
      if (Object.keys(output.UnprocessedKeys ?? {}).length > 0) {
        throw new Error("registry read incomplete");
      }
      const items = output.Responses?.[tableName] ?? [];
      const killed = items.some((item) => item.pk?.S === KILL_KEY);
      const tunnelItem = items.find((item) => item.pk?.S === `TUNNEL#${name}`);
      return { tunnel: tunnelItem && toTunnel(tunnelItem), killed };
    },
  };
}

function toTunnel(item: Record<string, AttributeValue>): TunnelItem {
  const tunnel: TunnelItem = { visitors: new Set(item.visitors?.SS ?? []) };
  if (item.generation?.S !== undefined) tunnel.generation = item.generation.S;
  if (item.state?.S !== undefined) tunnel.state = item.state.S;
  if (item.leaseExpiresAt?.N !== undefined) tunnel.leaseExpiresAt = Number(item.leaseExpiresAt.N);
  if (item.protocolVersion?.N !== undefined)
    tunnel.protocolVersion = Number(item.protocolVersion.N);
  return tunnel;
}

import { GetItemCommand, type GetItemCommandOutput } from "@aws-sdk/client-dynamodb";
import type { Registry, TunnelItem } from "./ports.ts";

export interface DynamoReader {
  send(command: GetItemCommand): Promise<GetItemCommandOutput>;
}

/** Reads the Tunnel item as `docs/registry-schema.md` lays it out. */
export function createDynamoRegistry(client: DynamoReader, tableName: string): Registry {
  return {
    async getTunnel(name) {
      const { Item: item } = await client.send(
        new GetItemCommand({
          TableName: tableName,
          Key: { pk: { S: `TUNNEL#${name}` } },
          ConsistentRead: true,
        }),
      );
      if (!item) return undefined;

      const tunnel: TunnelItem = { visitors: new Set(item.visitors?.SS ?? []) };
      if (item.generation?.S !== undefined) tunnel.generation = item.generation.S;
      if (item.state?.S !== undefined) tunnel.state = item.state.S;
      if (item.leaseExpiresAt?.N !== undefined)
        tunnel.leaseExpiresAt = Number(item.leaseExpiresAt.N);
      if (item.protocolVersion?.N !== undefined)
        tunnel.protocolVersion = Number(item.protocolVersion.N);
      return tunnel;
    },
  };
}

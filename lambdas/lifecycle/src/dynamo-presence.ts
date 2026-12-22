import {
  ConditionalCheckFailedException,
  UpdateItemCommand,
  type UpdateItemCommandOutput,
} from "@aws-sdk/client-dynamodb";
import type { PresenceStore } from "./ports.ts";

export interface DynamoWriter {
  send(command: UpdateItemCommand): Promise<UpdateItemCommandOutput>;
}

/** Writes the Tunnel item's presence attributes as `docs/registry-schema.md` lays them out. */
export function createDynamoPresence(client: DynamoWriter, tableName: string): PresenceStore {
  return {
    async clearPresence(name, generation) {
      try {
        await client.send(
          new UpdateItemCommand({
            TableName: tableName,
            Key: { pk: { S: `TUNNEL#${name}` } },
            UpdateExpression: "REMOVE #generation, #state, #leaseExpiresAt, #protocolVersion",
            // A missing item has no generation, so the condition also keeps this from creating one.
            ConditionExpression: "#generation = :generation",
            ExpressionAttributeNames: {
              "#generation": "generation",
              "#state": "state",
              "#leaseExpiresAt": "leaseExpiresAt",
              "#protocolVersion": "protocolVersion",
            },
            ExpressionAttributeValues: { ":generation": { S: generation } },
          }),
        );
        return true;
      } catch (error) {
        if (error instanceof ConditionalCheckFailedException) return false;
        throw error;
      }
    },
  };
}

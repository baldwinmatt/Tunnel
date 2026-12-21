import {
  ConditionalCheckFailedException,
  GetItemCommand,
  PutItemCommand,
  type GetItemCommandOutput,
  type PutItemCommandOutput,
} from "@aws-sdk/client-dynamodb";
import type { Registry } from "./ports.ts";

export interface DynamoClient {
  send(command: GetItemCommand): Promise<GetItemCommandOutput>;
  send(command: PutItemCommand): Promise<PutItemCommandOutput>;
}

/** `ALLOW#<email>` and `JTI#<jti>` items as `docs/registry-schema.md` lays them out. */
export function createDynamoRegistry(
  client: DynamoClient,
  tableName: string,
  ownerEmail: string,
): Registry {
  return {
    ownerEmail,

    async isAllowed(email) {
      const { Item } = await client.send(
        new GetItemCommand({
          TableName: tableName,
          Key: { pk: { S: `ALLOW#${email}` } },
          ConsistentRead: true,
        }),
      );
      return Item !== undefined;
    },

    async consumeJti(jti, expiresAt) {
      try {
        await client.send(
          new PutItemCommand({
            TableName: tableName,
            Item: { pk: { S: `JTI#${jti}` }, ttl: { N: String(expiresAt) } },
            ConditionExpression: "attribute_not_exists(pk)",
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

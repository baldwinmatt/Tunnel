import { randomBytes } from "node:crypto";
import {
  CloudFrontKeyValueStoreClient,
  DescribeKeyValueStoreCommand,
  GetKeyCommand,
  PutKeyCommand,
} from "@aws-sdk/client-cloudfront-keyvaluestore";
// The KeyValueStore data plane is signed with SigV4A. The pure-JS signer avoids a native module.
import "@aws-sdk/signature-v4a";

const SLOTS = ["current", "previous"];
const KEY_BYTES = 32;
const PHYSICAL_RESOURCE_ID = "SigningKeys";

interface SeedEvent {
  RequestType: "Create" | "Update" | "Delete";
  ResourceProperties: { KvsArn: string };
}

export interface KeyValueStoreClient {
  send(command: { input: unknown }): Promise<{ ETag?: string }>;
}

async function slotExists(client: KeyValueStoreClient, kvsArn: string, key: string) {
  try {
    await client.send(new GetKeyCommand({ KvsARN: kvsArn, Key: key }));
    return true;
  } catch (error) {
    if ((error as { name?: string }).name === "ResourceNotFoundException") return false;
    throw error;
  }
}

/** Fills empty slots only, so a retried Create never replaces a key that is already in use. */
export async function seedSigningKeys(client: KeyValueStoreClient, kvsArn: string): Promise<void> {
  for (const slot of SLOTS) {
    if (await slotExists(client, kvsArn, slot)) continue;
    const { ETag } = await client.send(new DescribeKeyValueStoreCommand({ KvsARN: kvsArn }));
    await client.send(
      new PutKeyCommand({
        KvsARN: kvsArn,
        Key: slot,
        Value: randomBytes(KEY_BYTES).toString("base64"),
        IfMatch: ETag,
      }),
    );
  }
}

/**
 * Create and Update fill empty slots only, so a replaced store is repopulated and
 * a live key is never rotated here. Rotation belongs to the CLI, and the store
 * itself is CloudFormation's to delete.
 */
export function createHandler(client: KeyValueStoreClient) {
  return async (event: SeedEvent): Promise<{ PhysicalResourceId: string }> => {
    if (event.RequestType !== "Delete") {
      await seedSigningKeys(client, event.ResourceProperties.KvsArn);
    }
    return { PhysicalResourceId: PHYSICAL_RESOURCE_ID };
  };
}

export const handler = createHandler(new CloudFrontKeyValueStoreClient({}));

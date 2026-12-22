import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { createDynamoPresence } from "./dynamo-presence.ts";
import { handlePresenceEvent } from "./lifecycle.ts";
import type { LifecycleDeps } from "./ports.ts";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`missing environment variable ${name}`);
  return value;
}

const deps: LifecycleDeps = {
  presence: createDynamoPresence(new DynamoDBClient({}), required("TABLE_NAME")),
  log: (line) => console.log(JSON.stringify(line)),
};

/** Lambda entry point for the IoT presence rule: `$aws/events/presence/disconnected/+`. */
export function handler(event: unknown): Promise<void> {
  return handlePresenceEvent(event, deps);
}

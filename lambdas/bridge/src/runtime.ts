import { randomBytes } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { S3Client } from "@aws-sdk/client-s3";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { fromEnv } from "@aws-sdk/credential-provider-env";
import { createDynamoRegistry } from "./dynamo-registry.ts";
import { createMqttTransport } from "./mqtt-transport.ts";
import { createPageStore } from "./pages.ts";
import type { BridgeDeps, Scheduler } from "./ports.ts";
import { createBucketPageLoader } from "./s3-pages.ts";
import { createSecretsLoader } from "./secrets-manager.ts";
import { createTransportCache } from "./transport-cache.ts";

/** Bounds every registry read, the one on each new request included, so a stalled connection cannot hang a Visitor. */
const REGISTRY_REQUEST_TIMEOUT_MS = 5_000;
const REGISTRY_CONNECTION_TIMEOUT_MS = 2_000;

const DEFAULT_INGRESS_HEADER = "x-tunnel-ingress";

const systemScheduler: Scheduler = {
  now: () => Date.now(),
  monotonic: () => performance.now(),
  after(delayMs, callback) {
    const timer = setTimeout(callback, delayMs);
    return () => clearTimeout(timer);
  },
};

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`missing environment variable ${name}`);
  return value;
}

/**
 * Wires the real AWS clients. The MQTT connection is opened on demand and released when the invocation
 * ends, because an open socket keeps the runtime from completing the invocation.
 */
export function createRuntimeDeps(env: NodeJS.ProcessEnv): BridgeDeps {
  const region = required(env, "AWS_REGION");
  const iotEndpoint = required(env, "IOT_ENDPOINT");
  const credentials = fromEnv();
  let firstInvocation = true;

  const transports = createTransportCache(
    () =>
      createMqttTransport({
        endpoint: iotEndpoint,
        region,
        credentials,
        clientId: `br_${randomBytes(8).toString("hex")}`,
      }),
    systemScheduler,
  );

  const pages = createPageStore(
    createBucketPageLoader(new S3Client({ region }), required(env, "PAGES_BUCKET")),
    systemScheduler,
  );
  // The store loads every page together on first use; starting that here keeps the S3 round trips out of
  // the first error page's response time. The load never rejects. It is deliberately not tied to a request:
  // it runs once per environment whoever calls.
  void pages.get("error");

  return {
    secretHeader: (env.INGRESS_HEADER ?? DEFAULT_INGRESS_HEADER).toLowerCase(),
    loadSecrets: createSecretsLoader(
      new SecretsManagerClient({ region }),
      required(env, "INGRESS_SECRET_ARN"),
      systemScheduler,
    ),
    registry: createDynamoRegistry(
      new DynamoDBClient({
        region,
        requestHandler: {
          requestTimeout: REGISTRY_REQUEST_TIMEOUT_MS,
          connectionTimeout: REGISTRY_CONNECTION_TIMEOUT_MS,
        },
      }),
      required(env, "TABLE_NAME"),
    ),
    pages,
    connect: transports.connect,
    release: transports.release,
    scheduler: systemScheduler,
    randomBytes: (length) => randomBytes(length),
    log: (line) => console.log(JSON.stringify(line)),
    ownerEmail: required(env, "OWNER_EMAIL"),
    coldStart() {
      const cold = firstInvocation;
      firstInvocation = false;
      return cold;
    },
  };
}

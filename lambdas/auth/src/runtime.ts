import { randomBytes } from "node:crypto";
import { CloudFrontKeyValueStoreClient } from "@aws-sdk/client-cloudfront-keyvaluestore";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { createCognitoIdentity } from "./cognito.ts";
import { createDynamoRegistry } from "./dynamo-registry.ts";
import { createKvsSigningKeys } from "./kvs-signing-keys.ts";
import type { AuthDeps, Clock } from "./ports.ts";
import { createSecretsLoader } from "./secrets-manager.ts";

const DEFAULT_INGRESS_HEADER = "x-tunnel-ingress";

const systemClock: Clock = { nowSeconds: () => Math.floor(Date.now() / 1000) };

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`missing environment variable ${name}`);
  return value;
}

/** Wires the real AWS clients; nothing here has a default that names a real domain or account. */
export function createRuntimeDeps(env: NodeJS.ProcessEnv): AuthDeps {
  return {
    parentDomain: required(env, "PARENT_DOMAIN"),
    loginHost: required(env, "LOGIN_HOST"),
    secretHeader: (env.INGRESS_HEADER ?? DEFAULT_INGRESS_HEADER).toLowerCase(),
    loadSecrets: createSecretsLoader(
      new SecretsManagerClient({}),
      required(env, "INGRESS_SECRET_ARN"),
      systemClock,
    ),
    keys: createKvsSigningKeys(
      new CloudFrontKeyValueStoreClient({}),
      required(env, "KVS_ARN"),
      systemClock,
    ),
    registry: createDynamoRegistry(
      new DynamoDBClient({}),
      required(env, "TABLE_NAME"),
      required(env, "OWNER_EMAIL"),
    ),
    identity: createCognitoIdentity({
      domain: required(env, "COGNITO_DOMAIN"),
      clientId: required(env, "COGNITO_CLIENT_ID"),
      issuer: required(env, "COGNITO_ISSUER"),
      clock: systemClock,
      fetch: (url, init) => fetch(url, init),
    }),
    clock: systemClock,
    random: { bytes: (length) => randomBytes(length) },
    log: (line) => console.log(JSON.stringify(line)),
  };
}

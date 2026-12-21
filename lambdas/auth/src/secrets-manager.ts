import {
  GetSecretValueCommand,
  type GetSecretValueCommandOutput,
} from "@aws-sdk/client-secrets-manager";
import type { Clock, IngressSecrets } from "./ports.ts";

export interface SecretReader {
  send(command: GetSecretValueCommand): Promise<GetSecretValueCommandOutput>;
}

/** A rotation applies to warm environments within this time, without a redeploy. */
const CACHE_SECONDS = 5 * 60;

/** The secret value is JSON: `{"current": "...", "previous": ""}`; `previous` may be empty or absent. */
export function createSecretsLoader(
  client: SecretReader,
  secretId: string,
  clock: Clock,
): () => Promise<IngressSecrets> {
  let cached: { secrets: IngressSecrets; expiresAt: number } | undefined;
  return async () => {
    if (cached && cached.expiresAt > clock.nowSeconds()) return cached.secrets;
    const { SecretString } = await client.send(new GetSecretValueCommand({ SecretId: secretId }));
    const secrets = parseSecrets(SecretString);
    cached = { secrets, expiresAt: clock.nowSeconds() + CACHE_SECONDS };
    return secrets;
  };
}

function parseSecrets(secretString: string | undefined): IngressSecrets {
  const parsed: unknown = JSON.parse(secretString ?? "");
  const { current, previous } = parsed as { current?: unknown; previous?: unknown };
  if (typeof current !== "string") throw new Error("ingress secret has no current value");
  return typeof previous === "string" ? { current, previous } : { current };
}

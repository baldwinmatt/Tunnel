import { constantTimeEqual } from "./compare.ts";
import type { IngressSecrets } from "./ports.ts";

/** Anything shorter is a placeholder or a misconfiguration, never a credential. */
const MIN_SECRET_LENGTH = 32;

export function isTrustedRequest(presented: string | undefined, secrets: IngressSecrets): boolean {
  if (!presented) return false;
  return [secrets.current, secrets.previous]
    .filter((secret): secret is string => !!secret && isUsable(secret))
    .map((secret) => constantTimeEqual(presented, secret))
    .some(Boolean);
}

function isUsable(secret: string): boolean {
  return secret.length >= MIN_SECRET_LENGTH && secret.trim() !== "";
}

import { createHash, timingSafeEqual } from "node:crypto";
import type { IngressSecrets } from "./ports.ts";

/** Anything shorter is a placeholder or a misconfiguration, never a credential. */
const MIN_SECRET_LENGTH = 32;

/** Hashing first gives `timingSafeEqual` equal-length inputs, so length does not leak either. */
export function isTrustedRequest(presented: string | undefined, secrets: IngressSecrets): boolean {
  if (!presented) return false;
  const presentedDigest = digest(presented);
  return [secrets.current, secrets.previous]
    .filter((secret): secret is string => !!secret && isUsable(secret))
    .map((secret) => timingSafeEqual(presentedDigest, digest(secret)))
    .some(Boolean);
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function isUsable(secret: string): boolean {
  return secret.length >= MIN_SECRET_LENGTH && secret.trim() !== "";
}

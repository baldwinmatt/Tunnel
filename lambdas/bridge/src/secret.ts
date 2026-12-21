import { createHash, timingSafeEqual } from "node:crypto";
import type { IngressSecrets } from "./ports.ts";

/** Hashing first gives `timingSafeEqual` equal-length inputs, so length does not leak either. */
export function isTrustedRequest(presented: string | undefined, secrets: IngressSecrets): boolean {
  if (!presented) return false;
  const presentedDigest = digest(presented);
  return [secrets.current, secrets.previous]
    .filter((secret): secret is string => !!secret)
    .map((secret) => timingSafeEqual(presentedDigest, digest(secret)))
    .some(Boolean);
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

import { createHash, timingSafeEqual } from "node:crypto";

/** Hashing first gives `timingSafeEqual` equal-length inputs, so neither content nor length leaks. */
export function constantTimeEqual(left: string | Uint8Array, right: string | Uint8Array): boolean {
  return timingSafeEqual(digest(left), digest(right));
}

function digest(value: string | Uint8Array): Buffer {
  return createHash("sha256").update(value).digest();
}

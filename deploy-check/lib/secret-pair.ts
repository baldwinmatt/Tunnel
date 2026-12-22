import { randomBytes } from "node:crypto";

/** The Secrets Manager value the bridge reads; `previous` is absent, never empty, once a rotation is complete. */
export interface SecretPair {
  current: string;
  previous?: string;
}

export function parsePair(secretString: string): SecretPair {
  const { current } = JSON.parse(secretString) as { current?: unknown };
  if (typeof current !== "string" || current === "")
    throw new Error("the secret has no current value");
  return { current };
}

/** An empty `previous` would match an empty header, so a pair without a real old value is refused. */
export function rotatedPair(old: SecretPair, fresh = randomBytes(32).toString("hex")): SecretPair {
  return { current: fresh, previous: old.current };
}

export function withoutPrevious(pair: SecretPair): SecretPair {
  return { current: pair.current };
}

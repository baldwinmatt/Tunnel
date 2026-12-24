import { randomBytes } from "node:crypto";

/** The Secrets Manager value the bridge reads; `previous` is absent, never empty, once a rotation is complete. */
export interface SecretPair {
  current: string;
  previous?: string;
}

/**
 * An empty `previous` counts as absent: it never matches a header, and `withoutPrevious` removes it.
 * Failures carry fixed text only: a parse error from a secret's content could quote the secret. */
export function parsePair(secretString: string): SecretPair {
  let current: unknown;
  let previous: unknown;
  try {
    ({ current, previous } = JSON.parse(secretString) as { current?: unknown; previous?: unknown });
  } catch {
    throw new Error("the secret is not JSON");
  }
  if (typeof current !== "string" || current === "")
    throw new Error("the secret has no current value");
  return typeof previous === "string" && previous !== "" ? { current, previous } : { current };
}

/** The old value becomes `previous`; it is never empty, because an empty value would match an empty header. */
export function rotatedPair(old: SecretPair): SecretPair {
  return { current: randomBytes(32).toString("hex"), previous: old.current };
}

export function withoutPrevious(pair: SecretPair): SecretPair {
  return { current: pair.current };
}

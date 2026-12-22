import { randomBytes } from "node:crypto";
import { nonceHash, signToken } from "../../lambdas/auth/src/tokens.ts";

/** `docs/auth-tokens.md`: a Grant lives 60 s at most. */
const GRANT_SECONDS = 60;
const MIN_KEY_BYTES = 32;
export const SESSION_COOKIE_NAME = "__Host-tunnel-session";
export const NONCE_COOKIE_NAME = "__Host-tunnel-nonce";

/** The KeyValueStore holds the key as canonical base64; the Function and the Auth Lambda apply the same rule. */
export function decodeSigningKey(value: string | undefined): Uint8Array {
  const key = Buffer.from(value ?? "", "base64");
  if (!value || key.toString("base64") !== value || key.length < MIN_KEY_BYTES) {
    throw new Error("the signing key in the KeyValueStore is missing or unusable");
  }
  return key;
}

export interface SessionRequest {
  email: string;
  host: string;
  nowSeconds: number;
  lifetimeSeconds: number;
}

export function mintSession(key: Uint8Array, request: SessionRequest): string {
  return signToken(
    "session",
    {
      e: request.email.toLowerCase(),
      h: request.host.toLowerCase(),
      x: request.nowSeconds + request.lifetimeSeconds,
    },
    key,
  );
}

export interface MintedGrant {
  token: string;
  /** The `__Host-tunnel-nonce` cookie value the Grant is bound to. */
  nonce: string;
}

export function mintGrant(
  key: Uint8Array,
  request: Omit<SessionRequest, "lifetimeSeconds"> & { loginLifetimeSeconds: number },
): MintedGrant {
  const nonce = randomBytes(32).toString("base64url");
  const token = signToken(
    "grant",
    {
      e: request.email.toLowerCase(),
      h: request.host.toLowerCase(),
      n: nonceHash(nonce),
      x: request.nowSeconds + GRANT_SECONDS,
      j: randomBytes(16).toString("base64url"),
      l: request.nowSeconds + request.loginLifetimeSeconds,
    },
    key,
  );
  return { token, nonce };
}

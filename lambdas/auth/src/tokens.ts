import { createHash, createHmac } from "node:crypto";
import { constantTimeEqual } from "./compare.ts";

/** Formats and verification order: `docs/auth-tokens.md`. */

export interface SessionClaims {
  e: string;
  h: string;
  x: number;
}

export interface GrantClaims {
  e: string;
  h: string;
  n: string;
  x: number;
  j: string;
  /** Expiry of the login-host session that authorised the Grant; the Session issued from it ends then. */
  l: number;
}

interface ClaimsByKind {
  session: SessionClaims;
  grant: GrantClaims;
}

type Kind = keyof ClaimsByKind;

const DOMAINS: Record<Kind, string> = {
  session: "tunnel-session-v1",
  grant: "tunnel-grant-v1",
};

const CLAIM_SHAPES: Record<Kind, Record<string, "string" | "integer">> = {
  session: { e: "string", h: "string", x: "integer" },
  grant: { e: "string", h: "string", n: "string", x: "integer", j: "string", l: "integer" },
};

const BASE64URL = /^[A-Za-z0-9_-]+$/;
const MAC_BYTES = 32;
const MIN_KEY_BYTES = 32;

/** Every instant a token must still be before. */
const EXPIRIES: { [K in Kind]: (claims: ClaimsByKind[K]) => number[] } = {
  session: (claims) => [claims.x],
  grant: (claims) => [claims.x, claims.l],
};

export function signToken<K extends Kind>(
  kind: K,
  claims: ClaimsByKind[K],
  key: Uint8Array,
): string {
  const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  return `v1.${payload}.${mac(kind, payload, key)}`;
}

/**
 * Every key is checked, with no early exit, so the time taken does not say which slot matched.
 * Any failure returns `undefined`: callers get no reason to relay.
 */
export function verifyToken<K extends Kind>(
  kind: K,
  token: string,
  keys: readonly (Uint8Array | undefined)[],
  nowSeconds: number,
): ClaimsByKind[K] | undefined {
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  const [version, payload, presentedMac] = parts as [string, string, string];
  if (version !== "v1" || !BASE64URL.test(payload) || !BASE64URL.test(presentedMac)) {
    return undefined;
  }

  const presented = Buffer.from(presentedMac, "base64url");
  if (presented.length !== MAC_BYTES || presented.toString("base64url") !== presentedMac) {
    return undefined;
  }
  const matches = keys
    .filter((key): key is Uint8Array => key !== undefined && key.length >= MIN_KEY_BYTES)
    .map((key) => constantTimeEqual(presentedMac, mac(kind, payload, key)));
  if (!matches.some(Boolean)) return undefined;

  const claims = parseClaims(kind, payload);
  if (!claims) return undefined;
  const expiries = EXPIRIES[kind] as (claims: ClaimsByKind[K]) => number[];
  return expiries(claims).every((expiry) => nowSeconds < expiry) ? claims : undefined;
}

export function nonceHash(cookieValue: string): string {
  return createHash("sha256").update(cookieValue, "ascii").digest("base64url");
}

/** Host binding and nonce binding of a Grant; `jti` consumption is the caller's last step. */
export function grantMatchesRequest(
  claims: GrantClaims,
  requestHost: string,
  nonceCookie: string | undefined,
): boolean {
  if (claims.h !== requestHost || nonceCookie === undefined) return false;
  return constantTimeEqual(claims.n, nonceHash(nonceCookie));
}

function mac(kind: Kind, payload: string, key: Uint8Array): string {
  return createHmac("sha256", key).update(`${DOMAINS[kind]}\n${payload}`).digest("base64url");
}

function parseClaims<K extends Kind>(kind: K, payload: string): ClaimsByKind[K] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;

  const shape = CLAIM_SHAPES[kind];
  const record = parsed as Record<string, unknown>;
  const names = Object.keys(shape);
  if (Object.keys(record).length !== names.length) return undefined;
  for (const name of names) {
    const value = record[name];
    const wellTyped =
      shape[name] === "string" ? typeof value === "string" : Number.isInteger(value);
    if (!wellTyped) return undefined;
  }
  if (!isLowercase(record.e as string) || !isLowercase(record.h as string)) return undefined;
  return record as unknown as ClaimsByKind[K];
}

function isLowercase(value: string): boolean {
  return value !== "" && value === value.toLowerCase();
}

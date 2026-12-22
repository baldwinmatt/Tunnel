import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { nonceHash, verifyToken } from "../../lambdas/auth/src/tokens.ts";
import { decodeSigningKey, mintGrant, mintSession } from "../lib/session-mint.ts";

interface Vector {
  name: string;
  verify_as: "session" | "grant";
  token: string;
  claims?: Record<string, unknown>;
  signed_with?: string;
  expect: string;
}
const spec = JSON.parse(
  readFileSync(join(import.meta.dirname, "..", "..", "spec", "vectors", "auth.json"), "utf8"),
) as { keys: Record<string, string>; vectors: Vector[] };
const current = decodeSigningKey(spec.keys["current"]);

describe("decodeSigningKey", () => {
  it("accepts canonical base64 of at least 32 bytes", () => {
    expect(current).toHaveLength(32);
  });

  it.each([undefined, "", "not base64!!", Buffer.alloc(16, 1).toString("base64")])(
    "refuses %j without echoing it",
    (value) => {
      expect(() => decodeSigningKey(value)).toThrow(/missing or unusable/);
    },
  );
});

describe("mintSession", () => {
  it("reproduces the spec's valid session vector byte for byte", () => {
    const vector = spec.vectors.find((entry) => entry.name === "session_valid")!;
    const claims = vector.claims as { e: string; h: string; x: number };
    const token = mintSession(current, {
      email: claims.e,
      host: claims.h,
      nowSeconds: claims.x - 3600,
      lifetimeSeconds: 3600,
    });
    expect(token).toBe(vector.token);
  });

  it("lowercases the email and host the way the verifiers require", () => {
    const token = mintSession(current, {
      email: "Owner@Example.test",
      host: "Demo.T.Example.test",
      nowSeconds: 1_800_000_000,
      lifetimeSeconds: 60,
    });
    expect(verifyToken("session", token, [current], 1_800_000_001)).toEqual({
      e: "owner@example.test",
      h: "demo.t.example.test",
      x: 1_800_000_060,
    });
  });
});

describe("mintGrant", () => {
  const request = {
    email: "visitor@example.test",
    host: "demo.t.example.test",
    nowSeconds: 1_800_000_000,
    loginLifetimeSeconds: 3600,
  };

  it("verifies as a Grant bound to its nonce, host and a 60 s lifetime", () => {
    const { token, nonce } = mintGrant(current, request);
    const claims = verifyToken("grant", token, [current], request.nowSeconds)!;
    expect(claims).toMatchObject({
      e: request.email,
      h: request.host,
      x: 1_800_000_060,
      l: 1_800_003_600,
    });
    expect(claims.n).toBe(nonceHash(nonce));
    expect(nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("is not accepted as a Session, nor after its minute", () => {
    const { token } = mintGrant(current, request);
    expect(verifyToken("session", token, [current], request.nowSeconds)).toBeUndefined();
    expect(verifyToken("grant", token, [current], request.nowSeconds + 60)).toBeUndefined();
  });

  it("uses a fresh jti and nonce each time", () => {
    const a = mintGrant(current, request);
    const b = mintGrant(current, request);
    expect(a.token).not.toBe(b.token);
    expect(a.nonce).not.toBe(b.nonce);
  });
});

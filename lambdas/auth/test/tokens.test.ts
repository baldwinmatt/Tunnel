import { describe, expect, it } from "vitest";
import { grantMatchesRequest, nonceHash, signToken, verifyToken } from "../src/tokens.ts";
import { nonceHashVectors, testKeys, tokenVectors } from "./support/vectors.ts";

const verificationKeys = [testKeys.current, testKeys.previous];

describe("token vectors", () => {
  for (const vector of tokenVectors) {
    it(vector.name, () => {
      const claims = verifyToken(vector.verify_as, vector.token, verificationKeys, vector.now);
      const accepted =
        claims !== undefined &&
        claims.h === vector.request_host &&
        (vector.verify_as === "session" ||
          grantMatchesRequest(claims as never, vector.request_host, vector.nonce_cookie));

      if (vector.expect === "invalid") return expect(accepted).toBe(false);
      expect(accepted).toBe(true);
      expect(claims).toEqual(vector.claims);
    });
  }

  it("re-signs every canonical valid vector to the exact bytes", () => {
    const canonical = tokenVectors.filter(
      (vector) => vector.expect === "valid" && vector.name !== "session_key_order_swapped_is_valid",
    );
    expect(canonical.length).toBeGreaterThan(0);
    for (const vector of canonical) {
      const key = vector.signed_with === "previous" ? testKeys.previous : testKeys.current;
      expect(signToken(vector.verify_as, vector.claims as never, key)).toBe(vector.token);
    }
  });
});

describe("nonceHash", () => {
  for (const vector of nonceHashVectors) {
    it(vector.name, () => expect(nonceHash(vector.cookie)).toBe(vector.n));
  }
});

describe("verifyToken key hygiene", () => {
  it("ignores keys shorter than 32 bytes", () => {
    const short = Buffer.alloc(16, 1);
    const token = signToken(
      "session",
      { e: "a@example.test", h: "demo.t.example.test", x: 2_000_000_000 },
      short,
    );
    expect(verifyToken("session", token, [short], 1_800_000_000)).toBeUndefined();
    expect(verifyToken("session", token, [Buffer.alloc(0)], 1_800_000_000)).toBeUndefined();
  });
});

describe("verifyToken", () => {
  it("accepts only keys it is given", () => {
    const vector = tokenVectors.find((candidate) => candidate.name === "session_valid")!;
    expect(verifyToken("session", vector.token, [testKeys.previous], vector.now)).toBeUndefined();
    expect(verifyToken("session", vector.token, [], vector.now)).toBeUndefined();
    expect(
      verifyToken("session", vector.token, [undefined, testKeys.current], vector.now),
    ).toBeDefined();
  });
});

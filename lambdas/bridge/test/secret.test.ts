import { describe, expect, it } from "vitest";
import { isTrustedRequest } from "../src/secret.ts";

describe("isTrustedRequest", () => {
  const secrets = { current: "cur-secret", previous: "old-secret" };

  it("accepts the current and the previous secret", () => {
    expect(isTrustedRequest("cur-secret", secrets)).toBe(true);
    expect(isTrustedRequest("old-secret", secrets)).toBe(true);
  });

  it("rejects a missing, empty or wrong value", () => {
    expect(isTrustedRequest(undefined, secrets)).toBe(false);
    expect(isTrustedRequest("", secrets)).toBe(false);
    expect(isTrustedRequest("cur-secre", secrets)).toBe(false);
    expect(isTrustedRequest("cur-secret!", secrets)).toBe(false);
  });

  it("never matches an empty configured previous secret", () => {
    expect(isTrustedRequest("", { current: "cur-secret", previous: "" })).toBe(false);
    expect(isTrustedRequest("", { current: "cur-secret" })).toBe(false);
  });
});

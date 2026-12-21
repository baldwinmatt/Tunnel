import { describe, expect, it } from "vitest";
import { isTrustedRequest } from "../src/secret.ts";

const CURRENT = "current-secret-0123456789-abcdefghij";
const PREVIOUS = "previous-secret-0123456789-abcdefghi";

describe("isTrustedRequest", () => {
  const secrets = { current: CURRENT, previous: PREVIOUS };

  it("accepts the current and the previous secret", () => {
    expect(isTrustedRequest(CURRENT, secrets)).toBe(true);
    expect(isTrustedRequest(PREVIOUS, secrets)).toBe(true);
  });

  it("rejects a missing, empty, wrong or padded value", () => {
    expect(isTrustedRequest(undefined, secrets)).toBe(false);
    expect(isTrustedRequest("", secrets)).toBe(false);
    expect(isTrustedRequest(CURRENT.slice(0, -1), secrets)).toBe(false);
    expect(isTrustedRequest(` ${CURRENT} `, secrets)).toBe(false);
  });

  it("never matches an empty, short or absent configured secret", () => {
    expect(isTrustedRequest("", { current: CURRENT, previous: "" })).toBe(false);
    expect(isTrustedRequest("short", { current: "short" })).toBe(false);
    expect(isTrustedRequest(" ".repeat(40), { current: " ".repeat(40) })).toBe(false);
  });
});

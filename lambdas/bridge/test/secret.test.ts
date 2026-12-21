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
    expect(isTrustedRequest("   ", secrets)).toBe(false);
    expect(isTrustedRequest(CURRENT.slice(0, -1), secrets)).toBe(false);
    expect(isTrustedRequest(`${CURRENT}!`, secrets)).toBe(false);
    expect(isTrustedRequest(` ${CURRENT} `, secrets)).toBe(false);
  });

  it("never matches an empty or absent previous secret", () => {
    expect(isTrustedRequest("", { current: CURRENT, previous: "" })).toBe(false);
    expect(isTrustedRequest("", { current: CURRENT })).toBe(false);
    expect(isTrustedRequest(undefined, { current: CURRENT })).toBe(false);
  });

  it("ignores a whitespace-only or short configured secret, even when presented exactly", () => {
    const blanks = " ".repeat(40);
    expect(isTrustedRequest(blanks, { current: CURRENT, previous: blanks })).toBe(false);
    expect(isTrustedRequest("short-secret", { current: "short-secret" })).toBe(false);
    expect(isTrustedRequest("short-secret", { current: CURRENT, previous: "short-secret" })).toBe(
      false,
    );
    expect(isTrustedRequest("a".repeat(31), { current: "a".repeat(31) })).toBe(false);
    expect(isTrustedRequest("a".repeat(32), { current: "a".repeat(32) })).toBe(true);
  });
});

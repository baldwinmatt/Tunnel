import { describe, expect, it } from "vitest";
import { accountOfArn, assertSameAccount } from "../lib/account-guard.ts";
import { parseClaimedNames } from "../lib/names.ts";

describe("parseClaimedNames", () => {
  it("reads the name column of `tunnel names ls` (crates/tunnel-cli/src/commands.rs)", () => {
    expect(parseClaimedNames("alpha         online\nbeta-two      offline\n")).toEqual([
      "alpha",
      "beta-two",
    ]);
  });

  it("reads an empty listing", () => {
    expect(parseClaimedNames("no names claimed\n")).toEqual([]);
  });
});

describe("assertSameAccount", () => {
  const arn = "arn:aws:cloudfront::123456789012:key-value-store/example";

  it("reads the account from an ARN", () => {
    expect(accountOfArn(arn)).toBe("123456789012");
    expect(accountOfArn(undefined)).toBeUndefined();
  });

  it("accepts the same account and ignores unset ARNs", () => {
    expect(() => assertSameAccount([arn, undefined], "123456789012")).not.toThrow();
  });

  it("refuses another account without naming either", () => {
    expect(() => assertSameAccount([arn], "210987654321")).toThrow(/different account/);
    try {
      assertSameAccount([arn], "210987654321");
    } catch (error) {
      expect((error as Error).message).not.toMatch(/123456789012|210987654321/);
    }
  });
});

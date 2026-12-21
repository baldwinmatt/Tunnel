import { describe, expect, it } from "vitest";
import { isLocalPath, parseReturnTo, tunnelHostFrom } from "../src/hosts.ts";

const PARENT = "example.test";

describe("tunnelHostFrom", () => {
  it("accepts one valid label under t.<parent>", () => {
    expect(tunnelHostFrom("demo.t.example.test", PARENT)).toBe("demo.t.example.test");
    expect(tunnelHostFrom("a-b-3.t.example.test", PARENT)).toBe("a-b-3.t.example.test");
  });

  it.each([
    ["apex", "t.example.test"],
    ["parent apex", "example.test"],
    ["reserved auth", "auth.t.example.test"],
    ["reserved www", "www.t.example.test"],
    ["two labels", "a.demo.t.example.test"],
    ["other parent", "demo.t.example.org"],
    ["suffix trick", "demo.t.example.test.evil.test"],
    ["no t label", "demo.example.test"],
    ["uppercase", "Demo.t.example.test"],
    ["port", "demo.t.example.test:8443"],
    ["userinfo", "x@demo.t.example.test"],
    ["too short", "ab.t.example.test"],
    ["too long", `${"a".repeat(33)}.t.example.test`],
    ["leading hyphen", "-abc.t.example.test"],
    ["trailing hyphen", "abc-.t.example.test"],
    ["xn--", "xn--abc.t.example.test"],
    ["underscore", "a_bc.t.example.test"],
    ["empty", ""],
    ["trailing dot", "demo.t.example.test."],
  ])("rejects %s", (_label, host) => {
    expect(tunnelHostFrom(host, PARENT)).toBeUndefined();
  });

  it("accepts the name length limits", () => {
    expect(tunnelHostFrom(`abc.t.example.test`, PARENT)).toBeDefined();
    expect(tunnelHostFrom(`${"a".repeat(32)}.t.example.test`, PARENT)).toBeDefined();
  });
});

describe("isLocalPath", () => {
  it.each(["/", "/a", "/a/b?x=1&y=%20", "/_tunnel/x"])("accepts %s", (path) => {
    expect(isLocalPath(path)).toBe(true);
  });

  it.each([
    ["double slash", "//evil.test"],
    ["backslash after slash", "/\\evil.test"],
    ["backslash later", "/a\\b"],
    ["absolute URL", "https://evil.test/"],
    ["scheme-relative", "//"],
    ["empty", ""],
    ["no leading slash", "a/b"],
    ["newline", "/a\nb"],
    ["tab", "/\t/evil.test"],
    ["carriage return", "/a\rb"],
    ["nul", "/a\u0000b"],
    ["del", "/a\u007fb"],
    ["space", "/a b"],
    ["non-ascii", "/é"],
    ["fragment", "/a#b"],
    ["too long", `/${"a".repeat(2100)}`],
  ])("rejects %s", (_label, path) => {
    expect(isLocalPath(path)).toBe(false);
  });
});

describe("parseReturnTo", () => {
  it("splits a valid return_to into host and local path", () => {
    expect(parseReturnTo("https://demo.t.example.test/a/b?x=1", PARENT)).toEqual({
      host: "demo.t.example.test",
      pathAndQuery: "/a/b?x=1",
    });
    expect(parseReturnTo("https://demo.t.example.test/", PARENT)?.pathAndQuery).toBe("/");
  });

  it.each([
    ["http scheme", "http://demo.t.example.test/"],
    ["no scheme", "demo.t.example.test/"],
    ["scheme-relative", "//demo.t.example.test/"],
    ["apex", "https://t.example.test/"],
    ["auth", "https://auth.t.example.test/"],
    ["other parent", "https://demo.t.example.org/"],
    ["userinfo", "https://user@demo.t.example.test/"],
    ["userinfo trick", "https://demo.t.example.test@evil.test/"],
    ["port", "https://demo.t.example.test:8443/"],
    ["backslash host", "https://evil.test\\@demo.t.example.test/"],
    ["suffix trick", "https://demo.t.example.test.evil.test/"],
    ["no path", "https://demo.t.example.test"],
    ["double-slash path", "https://demo.t.example.test//evil.test"],
    ["backslash path", "https://demo.t.example.test/\\evil.test"],
    ["query only", "https://demo.t.example.test?x=1"],
    ["control char", "https://demo.t.example.test/a\nb"],
    ["fragment", "https://demo.t.example.test/#x"],
    ["javascript", "javascript:alert(1)"],
    ["empty", ""],
  ])("rejects %s", (_label, value) => {
    expect(parseReturnTo(value, PARENT)).toBeUndefined();
  });
});

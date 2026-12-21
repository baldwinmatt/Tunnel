import { describe, expect, it } from "vitest";
import { filterOriginCookies } from "../src/cookies.ts";

describe("filterOriginCookies", () => {
  it("drops cookies with a Domain attribute in any case", () => {
    expect(
      filterOriginCookies([
        "a=1; Domain=example.com",
        "b=2; domain=.example.com; Path=/",
        "c=3; DOMAIN=x",
      ]),
    ).toEqual([]);
  });

  it("drops cookies whose name starts with __Host-tunnel", () => {
    expect(
      filterOriginCookies([
        "__Host-tunnel-session=x; Path=/",
        "__Host-tunnel=y",
        " __Host-tunnel-nonce=z",
      ]),
    ).toEqual([]);
  });

  it("passes other cookies through untouched and in order", () => {
    const cookies = ["sid=abc; Path=/; HttpOnly", "__Host-app=1; Secure; Path=/", "theme=dark"];
    expect(filterOriginCookies(cookies)).toEqual(cookies);
  });

  it("does not mistake a value or attribute that merely contains domain for a Domain attribute", () => {
    const cookies = ["d=domain=1; Path=/", "e=2; Path=/domain", "domain=3"];
    expect(filterOriginCookies(cookies)).toEqual(cookies);
  });
});

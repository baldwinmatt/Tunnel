import { describe, expect, it } from "vitest";
import { CookieJar } from "../lib/cookie-jar.ts";

const hostA = "a.t.example.test";
const hostB = "b.t.example.test";

describe("CookieJar", () => {
  it("keeps a host-only cookie for the host that set it and no sibling", () => {
    const jar = new CookieJar();
    expect(jar.store(hostA, "plain=1; Path=/")).toBe(true);
    expect(jar.headerFor(hostA)).toBe("plain=1");
    expect(jar.headerFor(hostB)).toBe("");
  });

  it("shares a Domain cookie with every sibling under that domain: the tossing the bridge must stop", () => {
    const jar = new CookieJar();
    expect(jar.store(hostA, "scoped=1; Path=/; Domain=t.example.test")).toBe(true);
    expect(jar.headerFor(hostB)).toBe("scoped=1");
    expect(jar.headerFor("other.example.test")).toBe("");
  });

  it("refuses a Domain the setting host is not under", () => {
    const jar = new CookieJar();
    expect(jar.store(hostA, "x=1; Domain=b.t.example.test")).toBe(false);
    expect(jar.store(hostA, "x=1; Domain=other.example.test")).toBe(false);
  });

  it("applies the __Host- prefix rules", () => {
    const jar = new CookieJar();
    expect(jar.store(hostA, "__Host-tunnel-evil=1; Path=/")).toBe(false);
    expect(jar.store(hostA, "__Host-tunnel-evil=1; Path=/; Secure; Domain=t.example.test")).toBe(
      false,
    );
    expect(jar.store(hostA, "__Host-tunnel-evil=1; Path=/; Secure")).toBe(true);
    expect(jar.headerFor(hostB)).toBe("");
  });

  it("replaces a cookie of the same name and scope, and a zero Max-Age deletes it", () => {
    const jar = new CookieJar();
    jar.store(hostA, "k=1");
    jar.store(hostA, "k=2");
    expect(jar.headerFor(hostA)).toBe("k=2");
    jar.store(hostA, "k=3; Max-Age=0");
    expect(jar.headerFor(hostA)).toBe("");
  });
});

import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { patternBytes, startFixture, type Fixture } from "../fixture/origin.ts";

let fixture: Fixture;
const url = (path: string) => `http://127.0.0.1:${fixture.port}${path}`;

beforeAll(async () => {
  fixture = await startFixture({ id: "A", port: 0 });
});
afterAll(() => fixture.stop());

describe("fixture Origin", () => {
  it("echoes the method, headers in order, query and a body digest", async () => {
    const body = Buffer.from("hello");
    const response = await fetch(url("/echo?x=1"), {
      method: "POST",
      body,
      headers: { "x-one": "1" },
    });
    const echoed = (await response.json()) as Record<string, unknown>;
    expect(echoed).toMatchObject({
      fixture: "A",
      method: "POST",
      path: "/echo",
      query: "x=1",
      bytes: 5,
      sha256: createHash("sha256").update(body).digest("hex"),
    });
    expect(JSON.stringify(echoed["headers"])).toContain("x-one");
  });

  it("answers with the status it is asked for", async () => {
    expect((await fetch(url("/status/429"))).status).toBe(429);
    expect((await fetch(url("/status/503"))).status).toBe(503);
  });

  it("serves a deterministic body of the requested length", async () => {
    const response = await fetch(url("/bytes/1000"));
    const bytes = Buffer.from(await response.arrayBuffer());
    expect(response.headers.get("content-length")).toBe("1000");
    expect(bytes.equals(patternBytes(0, 1000))).toBe(true);
  });

  it("serves a body with no declared length", async () => {
    const response = await fetch(url("/bytes-chunked/300000"));
    expect(response.headers.get("content-length")).toBeNull();
    expect((await response.arrayBuffer()).byteLength).toBe(300000);
  });

  it("sends several Set-Cookie headers, one with a Domain and one named __Host-tunnel", async () => {
    const response = await fetch(url("/cookies"), { headers: { host: "name.t.example.test" } });
    const cookies = response.headers.getSetCookie();
    expect(cookies).toHaveLength(4);
    expect(cookies.some((c) => /Domain=/i.test(c))).toBe(true);
    expect(cookies.some((c) => c.startsWith("__Host-tunnel-"))).toBe(true);
  });

  it("sends repeated headers and gzip bodies", async () => {
    const headers = await fetch(url("/headers"));
    expect(headers.headers.get("x-dup")).toBe("one, two");
    const gz = await fetch(url("/gzip"));
    expect(await gz.text()).toBe("gzip-ok");
    expect(gz.headers.get("content-encoding")).toBe("gzip");
  });

  it("emits SSE events and records an early client close", async () => {
    const controller = new AbortController();
    const response = await fetch(url("/sse?interval=20&count=0"), { signal: controller.signal });
    const reader = response.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toContain("id: 1");
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fixture.state.closedEarly.map((entry) => entry.path)).toContain("/sse");
  });

  it("holds a quiet SSE response open after its last event until the client leaves", async () => {
    const before = fixture.state.ended.length;
    const controller = new AbortController();
    const response = await fetch(url("/sse?count=1&hold=1"), { signal: controller.signal });
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("id: 1");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fixture.state.ended.length).toBe(before);
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fixture.state.ended.slice(before)).toMatchObject([{ path: "/sse", early: true }]);
  });

  it("records a finished response as ended, not early", async () => {
    const before = fixture.state.ended.length;
    await (await fetch(url("/status/200"))).text();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fixture.state.ended.slice(before)).toMatchObject([
      { path: "/status/200", early: false },
    ]);
  });

  it("serves the browser fidelity page", async () => {
    const page = await (await fetch(url("/"))).text();
    expect(page).toContain("multipart/form-data");
  });
});

describe("fixture Origin port clash", () => {
  it("names the port and the setting when it is already in use", async () => {
    await expect(startFixture({ id: "B", port: fixture.port })).rejects.toThrow(
      new RegExp(`port ${fixture.port} is in use by another process.*FIXTURE_PORT`),
    );
  });
});

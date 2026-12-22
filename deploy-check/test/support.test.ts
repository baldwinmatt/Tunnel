import { createHash } from "node:crypto";
import { createServer, get, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { patternBytes } from "../fixture/origin.ts";
import { evaluateSetCookies } from "../lib/cookies.ts";
import { drain, patternDigest } from "../lib/streams.ts";

describe("evaluateSetCookies", () => {
  it("accepts host-only cookies and no others", () => {
    expect(evaluateSetCookies(["plain=1; Path=/", "second=2; Path=/"])).toBeUndefined();
  });

  it("flags a Domain attribute and a __Host-tunnel name", () => {
    expect(evaluateSetCookies(["a=1; Domain=t.example.test"])).toMatch(/Domain/);
    expect(evaluateSetCookies(["__Host-tunnel-evil=1; Path=/"])).toMatch(/__Host-tunnel/);
  });

  it("flags a missing ordinary cookie, since passing them through is the other half of the rule", () => {
    expect(evaluateSetCookies([])).toMatch(/no Set-Cookie/);
  });
});

describe("patternDigest", () => {
  it("matches the digest of the fixture's bytes", () => {
    const expected = createHash("sha256").update(patternBytes(0, 200_000)).digest("hex");
    expect(patternDigest(200_000)).toBe(expected);
  });
});

describe("drain", () => {
  let port: number;
  const server = createServer((request, response) => {
    if (request.url === "/ok") {
      response.writeHead(200, { "content-length": "4" }).end("data");
      return;
    }
    response.writeHead(200, { "content-length": "100" });
    response.write("short");
    setTimeout(() => response.destroy(), 20);
  });
  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => server.close());

  const fetchHead = (path: string) =>
    new Promise<IncomingMessage>((resolve) => get(`http://127.0.0.1:${port}${path}`, resolve));

  it("reports a complete transfer with its length and digest", async () => {
    const result = await drain(await fetchHead("/ok"), performance.now());
    expect(result).toMatchObject({ bytes: 4, completed: true });
    expect(result.sha256).toBe(createHash("sha256").update("data").digest("hex"));
  });

  it("reports a transfer cut mid-body as not completed", async () => {
    const result = await drain(await fetchHead("/cut"), performance.now());
    expect(result.completed).toBe(false);
    expect(result.bytes).toBe(5);
  });
});

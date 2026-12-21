import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const source = readFileSync(
  new URL("../functions/viewer-request-stub.js", import.meta.url),
  "utf8",
);

type Headers = Record<string, { value: string }>;
interface CloudFrontRequest {
  method: string;
  uri: string;
  headers: Headers;
  cookies: Record<string, { value: string }>;
}
type Result = CloudFrontRequest | { statusCode: number; headers?: Headers; body?: unknown };

function run(request: CloudFrontRequest): Result {
  const sandbox = { require: createRequire(import.meta.url), result: undefined as unknown };
  vm.runInNewContext(`${source}\nresult = handler;`, sandbox);
  return (sandbox.result as (event: unknown) => Result)({ request });
}

function sessionValue(payload: object): string {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${encoded}.unverified-signature`;
}

function baseRequest(overrides: Partial<CloudFrontRequest> = {}): CloudFrontRequest {
  return {
    method: "GET",
    uri: "/",
    headers: { host: { value: "demo.t.example.test" } },
    cookies: {},
    ...overrides,
  };
}

describe("viewer-request STUB (insecure, replaced by P9)", () => {
  it("rejects a request without the session cookie with a 401 JSON body", () => {
    const result = run(baseRequest());
    expect(result).toMatchObject({ statusCode: 401 });
  });

  it("rejects a cookie whose payload is not parseable", () => {
    const result = run(baseRequest({ cookies: { "__Host-tunnel-session": { value: "!!!.sig" } } }));
    expect(result).toMatchObject({ statusCode: 401 });
  });

  it("sets X-Tunnel-User from the payload email and forwards the viewer host", () => {
    const result = run(
      baseRequest({
        cookies: {
          "__Host-tunnel-session": {
            value: sessionValue({ email: "visitor@example.test", host: "x", exp: 1 }),
          },
        },
      }),
    ) as CloudFrontRequest;
    expect(result.headers["x-tunnel-user"]).toEqual({ value: "visitor@example.test" });
    expect(result.headers["x-tunnel-host"]).toEqual({ value: "demo.t.example.test" });
  });

  it.each([
    ["whitespace", "a b@example.test"],
    ["angle brackets", "<a>@example.test"],
    ["no at sign", "plain"],
    ["empty", ""],
    ["too long", `${"a".repeat(250)}@example.test`],
    ["not a string", 42],
  ])("rejects an email that is invalid: %s", (_label, email) => {
    const result = run(
      baseRequest({ cookies: { "__Host-tunnel-session": { value: sessionValue({ email }) } } }),
    );
    expect(result).toMatchObject({ statusCode: 401 });
  });

  it("overwrites an inbound X-Tunnel-User and X-Tunnel-Host", () => {
    const result = run(
      baseRequest({
        headers: {
          host: { value: "demo.t.example.test" },
          "x-tunnel-user": { value: "forged@example.test" },
          "x-tunnel-host": { value: "other.t.example.test" },
        },
        cookies: {
          "__Host-tunnel-session": { value: sessionValue({ email: "real@example.test" }) },
        },
      }),
    ) as CloudFrontRequest;
    expect(result.headers["x-tunnel-user"]?.value).toBe("real@example.test");
    expect(result.headers["x-tunnel-host"]?.value).toBe("demo.t.example.test");
  });

  it("does not let a forged X-Tunnel-User through when rejecting", () => {
    const result = run(
      baseRequest({
        headers: {
          host: { value: "demo.t.example.test" },
          "x-tunnel-user": { value: "forged@example.test" },
        },
      }),
    );
    expect(result).toMatchObject({ statusCode: 401 });
  });

  it("strips the session and nonce cookies but keeps others", () => {
    const result = run(
      baseRequest({
        cookies: {
          "__Host-tunnel-session": { value: sessionValue({ email: "a@example.test" }) },
          "__Host-tunnel-nonce": { value: "n" },
          app: { value: "keep" },
        },
      }),
    ) as CloudFrontRequest;
    expect(Object.keys(result.cookies)).toEqual(["app"]);
  });

  it("is labelled insecure and never sets a Domain attribute", () => {
    expect(source).toMatch(/INSECURE/);
    expect(source).not.toMatch(/Domain/i);
  });
});

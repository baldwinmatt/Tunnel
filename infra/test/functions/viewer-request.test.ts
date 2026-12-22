import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  MAX_FUNCTION_BYTES,
  authViewerRequestSource,
  viewerRequestSource,
} from "../../lib/edge-function.ts";
import {
  TUNNEL_DOMAIN,
  asRequest,
  asResponse,
  invoke,
  request,
  sha256Base64Url,
  storeWith,
  type EdgeRequest,
  type FakeStore,
} from "./support.ts";

interface Vector {
  name: string;
  verify_as: "session" | "grant";
  token: string;
  request_host: string;
  now: number;
  expect: "valid" | "invalid";
  claims?: { e: string };
}
const auth = JSON.parse(
  readFileSync(new URL("../../../spec/vectors/auth.json", import.meta.url), "utf8"),
) as { keys: { current: string; previous: string; unknown: string }; vectors: Vector[] };

const SESSION = "__Host-tunnel-session";
const NONCE = "__Host-tunnel-nonce";
const NOW = 1_800_000_000;
const HOST = "demo.t.example.test";

const keyStore = (): FakeStore =>
  storeWith({ current: auth.keys.current, previous: auth.keys.previous });

function sessionToken(email: string, host: string, expiry: number, key: string): string {
  const payload = Buffer.from(JSON.stringify({ e: email, h: host, x: expiry })).toString(
    "base64url",
  );
  const mac = createHmac("sha256", Buffer.from(key, "base64"))
    .update(`tunnel-session-v1\n${payload}`)
    .digest("base64url");
  return `v1.${payload}.${mac}`;
}

const validToken = () => sessionToken("visitor@example.test", HOST, NOW + 600, auth.keys.current);

const withSession = (overrides: Parameters<typeof request>[0] = {}) =>
  request({ cookies: { [SESSION]: { value: validToken() } }, ...overrides });

const run = (req: EdgeRequest, store: FakeStore = keyStore()) =>
  invoke({ request: req, store, nowSeconds: NOW });

describe("shared Session vectors", () => {
  for (const vector of auth.vectors.filter((entry) => entry.verify_as === "session")) {
    it(vector.name, async () => {
      const result = await invoke({
        request: request({
          host: vector.request_host,
          cookies: { [SESSION]: { value: vector.token } },
        }),
        store: keyStore(),
        nowSeconds: vector.now,
      });
      if (vector.expect === "valid") {
        expect(asRequest(result).headers["x-tunnel-user"]).toEqual({ value: vector.claims?.e });
      } else {
        expect(asResponse(result).statusCode).toBe(401);
      }
    });
  }
});

describe("header overwrite", () => {
  const FORGED = [
    "x-tunnel-host",
    "x-tunnel-user",
    "x-forwarded-host",
    "x-forwarded-proto",
    "x-forwarded-port",
    "x-tunnel-request-id",
    "forwarded",
    "x-real-ip",
    "x-forwarded-server",
    "x-original-host",
    "x-forwarded-for",
  ];
  const forgedHeaders = () => Object.fromEntries(FORGED.map((name) => [name, { value: "forged" }]));

  it("removes every forged header and sets the verified identity", async () => {
    const forwarded = asRequest(await run(withSession({ headers: forgedHeaders() })));
    expect(forwarded.headers["x-tunnel-host"]).toEqual({ value: HOST });
    expect(forwarded.headers["x-tunnel-user"]).toEqual({ value: "visitor@example.test" });
    for (const name of FORGED.filter((n) => n !== "x-tunnel-host" && n !== "x-tunnel-user")) {
      expect(forwarded.headers[name]).toBeUndefined();
    }
  });

  it("removes mixed-case names and duplicate values", async () => {
    const forwarded = asRequest(
      await run(
        withSession({
          headers: {
            "X-Tunnel-User": { value: "forged" },
            "X-Forwarded-Host": { value: "forged" },
            "x-tunnel-host": { value: "forged", multiValue: [{ value: "forged" }, { value: "x" }] },
          },
        }),
      ),
    );
    expect(Object.keys(forwarded.headers).filter((name) => /[A-Z]/.test(name))).toEqual([]);
    expect(forwarded.headers["x-tunnel-host"]).toEqual({ value: HOST });
    expect(forwarded.headers["x-forwarded-host"]).toBeUndefined();
  });

  it("sends the lowercase host without a port", async () => {
    const forwarded = asRequest(await run(withSession({ host: "Demo.T.Example.Test:443" })));
    expect(forwarded.headers["x-tunnel-host"]).toEqual({ value: HOST });
  });

  it("never lets forged identity through a rejection", async () => {
    const rejected = asResponse(await run(request({ headers: forgedHeaders() })));
    expect(JSON.stringify(rejected)).not.toContain("forged");
  });

  it("overwrites on the grant and logout paths and removes x-tunnel-user", async () => {
    for (const uri of ["/_tunnel/grant", "/_tunnel/logout"]) {
      const forwarded = asRequest(await run(request({ uri, headers: forgedHeaders() })));
      expect(forwarded.headers["x-tunnel-host"]).toEqual({ value: HOST });
      expect(forwarded.headers["x-tunnel-user"]).toBeUndefined();
      expect(forwarded.headers["x-forwarded-proto"]).toBeUndefined();
    }
  });
});

describe("cookies toward the origin", () => {
  it("strips the Session and nonce cookies and keeps the rest", async () => {
    const forwarded = asRequest(
      await run(
        withSession({
          cookies: {
            [SESSION]: { value: validToken() },
            [NONCE]: { value: "n" },
            app: { value: "keep" },
          },
        }),
      ),
    );
    expect(Object.keys(forwarded.cookies)).toEqual(["app"]);
  });

  it("removes any cookie header after processing", async () => {
    const forwarded = asRequest(
      await run(withSession({ headers: { cookie: { value: `${SESSION}=x` } } })),
    );
    expect(forwarded.headers.cookie).toBeUndefined();
  });

  it("leaves no cookies when only ours were present", async () => {
    const forwarded = asRequest(await run(withSession()));
    expect(forwarded.cookies).toEqual({});
  });

  it("keeps the nonce cookie on the grant path so the Auth Lambda can check it", async () => {
    const forwarded = asRequest(
      await run(request({ uri: "/_tunnel/grant", cookies: { [NONCE]: { value: "n" } } })),
    );
    expect(forwarded.cookies[NONCE]).toEqual({ value: "n" });
  });

  it("forwards a huge unrelated cookie and rejects a huge garbage Session", async () => {
    const big = "a".repeat(8000);
    const forwarded = asRequest(
      await run(
        withSession({
          cookies: {
            [SESSION]: { value: validToken() },
            big: { value: big },
          },
        }),
      ),
    );
    expect(forwarded.cookies.big?.value).toBe(big);
    const garbage = await run(
      request({ cookies: { [SESSION]: { value: "v1.".concat("a".repeat(100_000), ".b") } } }),
    );
    expect(asResponse(garbage).statusCode).toBe(401);
  });
});

describe("unauthenticated requests", () => {
  const navigation = { "sec-fetch-mode": { value: "navigate" } };

  it("answers a background request with 401 JSON and no cookie", async () => {
    const response = asResponse(await run(request()));
    expect(response.statusCode).toBe(401);
    expect(response.body).toBe('{"error":"unauthenticated"}');
    expect(response.headers["content-type"]?.value).toBe("application/json");
    expect(response.cookies).toBeUndefined();
  });

  it.each([
    ["Sec-Fetch-Mode navigate", navigation],
    ["Accept text/html", { accept: { value: "application/xhtml+xml, Text/HTML;q=0.9" } }],
  ])("redirects a navigation to login with a nonce: %s", async (_label, headers) => {
    const response = asResponse(await run(request({ headers })));
    expect(response.statusCode).toBe(302);
    const cookie = response.cookies?.[NONCE];
    expect(cookie?.attributes).toBe("Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=300");
    expect(cookie?.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const location = new URL(response.headers.location?.value ?? "");
    expect(location.origin).toBe(`https://auth.${TUNNEL_DOMAIN}`);
    expect(location.pathname).toBe("/login");
    expect(location.searchParams.get("nh")).toBe(sha256Base64Url(cookie?.value ?? ""));
    expect(location.searchParams.get("return_to")).toBe(`https://${HOST}/`);
    expect(response.headers["cache-control"]?.value).toBe("no-store");
  });

  it("issues a different nonce per request and never repeats a request id's secret", async () => {
    const first = asResponse(
      await invoke({
        request: request({ headers: navigation }),
        store: keyStore(),
        nowSeconds: NOW,
        requestId: "a",
      }),
    );
    const second = asResponse(
      await invoke({
        request: request({ headers: navigation }),
        store: keyStore(),
        nowSeconds: NOW,
        requestId: "b",
      }),
    );
    expect(first.cookies?.[NONCE]?.value).not.toBe(second.cookies?.[NONCE]?.value);
  });

  it("redirects a navigation whose Session is invalid", async () => {
    const response = asResponse(
      await run(
        request({
          headers: navigation,
          cookies: {
            [SESSION]: { value: sessionToken("a@example.test", HOST, NOW - 1, auth.keys.current) },
          },
        }),
      ),
    );
    expect(response.statusCode).toBe(302);
  });

  it("encodes host, path and query into return_to", async () => {
    const response = asResponse(
      await run(
        request({
          uri: "/a b/ü?x",
          headers: navigation,
          querystring: {
            q: { value: "1&2=3#4" },
            r: { value: "https://evil.test/", multiValue: [{ value: "x y" }, { value: "z" }] },
          },
        }),
      ),
    );
    const returnTo = new URL(response.headers.location?.value ?? "").searchParams.get("return_to");
    expect(returnTo).toBe(`https://${HOST}/a b/ü?x?q=1&2=3#4&r=x y&r=z`);
    expect(response.headers.location?.value).toContain("return_to=https%3A%2F%2F");
  });

  it("reads no key for a background request without a cookie", async () => {
    const store = keyStore();
    await run(request(), store);
    expect(store.reads).toEqual([]);
  });
});

describe("previous and unknown keys", () => {
  it("accepts a Session signed with the previous key", async () => {
    const token = sessionToken("visitor@example.test", HOST, NOW + 60, auth.keys.previous);
    const forwarded = asRequest(await run(request({ cookies: { [SESSION]: { value: token } } })));
    expect(forwarded.headers["x-tunnel-user"]?.value).toBe("visitor@example.test");
  });

  it("rejects a Session signed with an unknown key", async () => {
    const token = sessionToken("visitor@example.test", HOST, NOW + 60, auth.keys.unknown);
    const response = asResponse(await run(request({ cookies: { [SESSION]: { value: token } } })));
    expect(response.statusCode).toBe(401);
  });

  it("reads previous only when current does not verify", async () => {
    const store = keyStore();
    await run(withSession(), store);
    expect(store.reads).toEqual(["current"]);
    const old = sessionToken("a@example.test", HOST, NOW + 60, auth.keys.previous);
    const again = keyStore();
    await run(request({ cookies: { [SESSION]: { value: old } } }), again);
    expect(again.reads).toEqual(["current", "previous"]);
  });

  it.each(["", "not base64!!", Buffer.alloc(8).toString("base64"), `${auth.keys.previous}x`])(
    "treats an unusable previous slot as absent, not an outage: %j",
    async (value) => {
      const store = storeWith({ current: auth.keys.current, previous: value });
      const token = sessionToken("a@example.test", HOST, NOW + 60, auth.keys.unknown);
      const response = asResponse(
        await run(request({ cookies: { [SESSION]: { value: token } } }), store),
      );
      expect(response.statusCode).toBe(401);
    },
  );

  it("works with a store that has no previous slot", async () => {
    const store = storeWith({ current: auth.keys.current });
    expect(asRequest(await run(withSession(), store)).headers["x-tunnel-user"]).toBeDefined();
    const old = sessionToken("a@example.test", HOST, NOW + 60, auth.keys.previous);
    const response = asResponse(
      await run(request({ cookies: { [SESSION]: { value: old } } }), store),
    );
    expect(response.statusCode).toBe(401);
  });
});

describe("cross-origin check", () => {
  const state = (method: string, headers: Record<string, string> = {}) =>
    run(
      withSession({
        method,
        headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, { value: v }])),
      }),
    );

  it.each(["GET", "HEAD", "OPTIONS"])("exempts %s", async (method) => {
    const result = await state(method, {
      "sec-fetch-site": "cross-site",
      origin: "https://evil.test",
    });
    expect(asRequest(result).headers["x-tunnel-user"]).toBeDefined();
  });

  it.each(["POST", "PUT", "PATCH", "DELETE"])(
    "rejects %s from cross-site and same-site",
    async (method) => {
      for (const site of ["cross-site", "same-site"]) {
        const response = asResponse(await state(method, { "sec-fetch-site": site }));
        expect(response.statusCode).toBe(403);
        expect(response.body).toBe('{"error":"forbidden"}');
      }
    },
  );

  it("accepts same-origin, none, and requests with neither header", async () => {
    for (const headers of [
      { "sec-fetch-site": "same-origin" },
      { "sec-fetch-site": "none" },
      {} as Record<string, string>,
    ]) {
      expect(asRequest(await state("POST", headers)).headers["x-tunnel-user"]).toBeDefined();
    }
  });

  it("matches Origin against the request host", async () => {
    expect(asRequest(await state("POST", { origin: `https://${HOST}` })).method).toBe("POST");
    for (const origin of [
      "https://other.t.example.test",
      "null",
      `http://${HOST}`,
      `https://${HOST}:8443`,
    ]) {
      expect(asResponse(await state("POST", { origin })).statusCode).toBe(403);
    }
  });

  it("checks the Session before the origin", async () => {
    const response = asResponse(
      await run(request({ method: "POST", headers: { origin: { value: "https://evil.test" } } })),
    );
    expect(response.statusCode).toBe(401);
  });

  it("skips the check on the grant and logout paths", async () => {
    const forwarded = asRequest(
      await run(
        request({
          method: "POST",
          uri: "/_tunnel/logout",
          headers: { "sec-fetch-site": { value: "cross-site" } },
        }),
      ),
    );
    expect(forwarded.uri).toBe("/_tunnel/logout");
  });

  it("does not treat near-matches of the skip paths as exempt", async () => {
    for (const uri of ["/_tunnel/grant/", "/_tunnel/grants", "/_tunnel/Grant"]) {
      expect(asResponse(await run(request({ uri }))).statusCode).toBe(401);
    }
  });
});

describe("failing closed", () => {
  it("answers 503 when the store fails while verifying a Session", async () => {
    const store = keyStore();
    store.failing = true;
    expect(asResponse(await run(withSession(), store)).statusCode).toBe(503);
  });

  it("answers 503 when a navigation needs a nonce and the store fails", async () => {
    const store = keyStore();
    store.failing = true;
    const response = asResponse(
      await run(request({ headers: { "sec-fetch-mode": { value: "navigate" } } }), store),
    );
    expect(response.statusCode).toBe(503);
    expect(response.cookies).toBeUndefined();
  });

  it("answers 503 when the current key is missing", async () => {
    expect(asResponse(await run(withSession(), storeWith({}))).statusCode).toBe(503);
  });

  // Mirrors the unusable-key cases in lambdas/auth/test/adapters.test.ts; both sides
  // apply the same rule, so change the two tables together.
  const key32 = Buffer.alloc(32, 7).toString("base64");
  it.each([
    ["canonical 32 bytes", key32, true],
    ["canonical 33 bytes", Buffer.alloc(33, 7).toString("base64"), true],
    ["31 bytes", Buffer.alloc(31, 7).toString("base64"), false],
    ["empty", "", false],
    ["trailing newline", `${key32}\n`, false],
    [
      "URL-safe characters",
      Buffer.from(Array.from({ length: 32 }, () => 0xfb)).toString("base64url"),
      false,
    ],
    ["missing padding", key32.replace(/=+$/, ""), false],
    ["surrounding space", ` ${key32}`, false],
  ])("decodes a signing key like the Auth Lambda: %s", async (_label, current, usable) => {
    const token = sessionToken("v@example.test", HOST, NOW + 60, usable ? current : key32);
    const result = await run(
      request({ cookies: { [SESSION]: { value: token } } }),
      storeWith({ current }),
    );
    if (usable) expect(asRequest(result).headers["x-tunnel-user"]?.value).toBe("v@example.test");
    else expect(asResponse(result).statusCode).toBe(503);
  });

  it.each([
    ["too short", Buffer.alloc(8).toString("base64")],
    ["empty", ""],
    ["bad alphabet", "!".repeat(44)],
    ["bad padding", auth.keys.current.replace(/=$/, "")],
    ["not canonical", `${auth.keys.current.slice(0, -2)}B=`],
    ["trailing junk", `${auth.keys.current}\n`],
  ])("answers 503 for an unusable current key: %s", async (_label, current) => {
    const store = storeWith({ current, previous: auth.keys.previous });
    expect(asResponse(await run(withSession(), store)).statusCode).toBe(503);
  });

  it("answers 503 on any unexpected error, with the generic body", async () => {
    const broken = { ...withSession(), cookies: null } as unknown as EdgeRequest;
    const response = asResponse(await run(broken));
    expect(response.statusCode).toBe(503);
    expect(response.body).toBe('{"error":"unavailable"}');
  });

  it("rejects a missing Host and any Host that is not one valid label under the domain", async () => {
    expect(asResponse(await run({ ...request(), headers: {} })).statusCode).toBe(400);
    const hosts = [
      "evil.test",
      "demo.example.test",
      "demo.t.example.test.evil.test",
      "a b.t.example.test",
      "a.b.t.example.test",
      "ab.t.example.test",
      `${"a".repeat(33)}.t.example.test`,
      "-abc.t.example.test",
      "abc-.t.example.test",
      "xn--abc.t.example.test",
      "demo.t.example.test.",
      ".t.example.test",
      "de_mo.t.example.test",
    ];
    for (const host of hosts) {
      expect(asResponse(await run(withSession({ host }))).statusCode, host).toBe(400);
    }
  });

  it("accepts labels of 3 and 32 characters and reserved names", async () => {
    for (const label of ["abc", "a".repeat(32), "a-b", "www", "auth"]) {
      const host = `${label}.t.example.test`;
      const token = sessionToken("v@example.test", host, NOW + 60, auth.keys.current);
      const result = await run(request({ host, cookies: { [SESSION]: { value: token } } }));
      expect(asRequest(result).headers["x-tunnel-host"]?.value).toBe(host);
    }
  });

  it("accepts the apex host", async () => {
    const apex = request({ host: TUNNEL_DOMAIN, uri: "/_tunnel/logout" });
    expect(asRequest(await run(apex)).headers["x-tunnel-host"]?.value).toBe(TUNNEL_DOMAIN);
  });
});

describe("deployed source", () => {
  const source = viewerRequestSource(TUNNEL_DOMAIN);

  it("stays under the CloudFront Function size limit", () => {
    expect(Buffer.byteLength(source, "utf8")).toBeLessThan(MAX_FUNCTION_BYTES);
  });

  it("has the domain injected and no placeholder left", () => {
    expect(source).not.toContain("__TUNNEL_DOMAIN__");
    expect(source).toContain(`"${TUNNEL_DOMAIN}"`);
  });

  it("sets no cookie Domain and imports only runtime modules", () => {
    expect(source).not.toMatch(/Domain=/i);
    const modules = [...source.matchAll(/require\("([^"]+)"\)/g)].map((match) => match[1]);
    expect(modules.sort()).toEqual(["buffer", "cloudfront", "crypto"]);
    expect(source).not.toMatch(/^\s*import /m);
  });
});

describe("verified email", () => {
  it.each([
    ["non-ASCII", "vísitor@example.test"],
    ["space", "a b@example.test"],
    ["control character", "a\u0001@example.test"],
    ["newline", "a@example.test\n"],
    ["over 254 characters", `${"a".repeat(250)}@example.test`],
  ])("rejects a Session whose email is %s", async (_label, email) => {
    const token = sessionToken(email, HOST, NOW + 60, auth.keys.current);
    const response = asResponse(await run(request({ cookies: { [SESSION]: { value: token } } })));
    expect(response.statusCode).toBe(401);
  });

  it("accepts a 254-character email", async () => {
    const email = `${"a".repeat(241)}@example.test`;
    expect(email).toHaveLength(254);
    const token = sessionToken(email, HOST, NOW + 60, auth.keys.current);
    const forwarded = asRequest(await run(request({ cookies: { [SESSION]: { value: token } } })));
    expect(forwarded.headers["x-tunnel-user"]?.value).toBe(email);
  });
});

describe("public assets", () => {
  const forwardedAsset = async (uri: string, extra: Partial<EdgeRequest> = {}) =>
    run(request({ uri, headers: { "sec-fetch-mode": { value: "navigate" } }, ...extra }));

  it("forwards the assets prefix without a Session or a redirect, still scrubbed", async () => {
    const forwarded = asRequest(
      await forwardedAsset("/_tunnel/assets/style.css", {
        headers: {
          host: { value: HOST },
          "sec-fetch-mode": { value: "navigate" },
          "x-tunnel-user": { value: "forged" },
          "x-forwarded-for": { value: "1.2.3.4" },
        },
      }),
    );
    expect(forwarded.headers["x-tunnel-host"]).toEqual({ value: HOST });
    expect(forwarded.headers["x-tunnel-user"]).toBeUndefined();
    expect(forwarded.headers["x-forwarded-for"]).toBeUndefined();
  });

  it.each([
    "/_tunnel/assets",
    "/_tunnel/assetsX",
    "/_tunnel/assets/../grant",
    "/_tunnel/assets/a/../../x",
    "/_tunnel/assets/%2e%2e/grant",
    "/_tunnel/assets/%2E%2E%2Fgrant",
    "/_tunnel/assets/a%2fb",
    "/_tunnel/Assets/style.css",
    "/x/_tunnel/assets/style.css",
    "//_tunnel/assets/style.css",
    "/_tunnel/assets/a\\b",
  ])("does not exempt the lookalike %s", async (uri) => {
    expect(asResponse(await forwardedAsset(uri)).statusCode).toBe(302);
  });
});

describe("return_to query", () => {
  const returnTo = async (querystring: EdgeRequest["querystring"]) => {
    const response = asResponse(
      await run(request({ headers: { "sec-fetch-mode": { value: "navigate" } }, querystring })),
    );
    return new URL(response.headers.location?.value ?? "").searchParams.get("return_to");
  };

  it("keeps a valueless parameter valueless", async () => {
    expect(await returnTo({ debug: { value: "" } })).toBe(`https://${HOST}/?debug`);
  });

  it("keeps order and duplicates from multiValue", async () => {
    const result = await returnTo({
      b: { value: "2", multiValue: [{ value: "2" }, { value: "1" }, { value: "" }] },
      a: { value: "x" },
    });
    expect(result).toBe(`https://${HOST}/?b=2&b=1&b&a=x`);
  });

  it("passes the runtime's values through unchanged (raw assumption)", async () => {
    const result = await returnTo({
      a: { value: "%26" },
      b: { value: "%23" },
      c: { value: "%3D" },
      d: { value: "+" },
      e: { value: "%20" },
    });
    expect(result).toBe(`https://${HOST}/?a=%26&b=%23&c=%3D&d=+&e=%20`);
  });
});

describe("runtime syntax", () => {
  const sources = [viewerRequestSource(TUNNEL_DOMAIN), authViewerRequestSource()];

  it("uses no for...of loop, which cloudfront-js-2.0 may not support", () => {
    for (const source of sources) {
      expect(source).not.toMatch(/\bfor\s*\(\s*(const|let|var)\s+[^;)]*\bof\b/);
    }
  });

  it("uses no spread, optional chaining, nullish coalescing, class or import statements", () => {
    for (const source of sources) {
      expect(source).not.toMatch(/\.\.\.|\?\.|\?\?|\bclass\s|^\s*import\s|\bfor\s+await\b/m);
    }
  });

  it("injects the domain literally even when it contains replacement patterns", () => {
    expect(viewerRequestSource("a$&b.test")).toContain('"a$&b.test"');
  });
});

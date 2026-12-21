import { describe, expect, it } from "vitest";
import type { AuthResponse } from "../src/auth.ts";
import { signToken, verifyToken } from "../src/tokens.ts";
import { testKeys } from "./support/vectors.ts";
import {
  cookiePair,
  cookieValue,
  logText,
  LOGIN_HOST,
  NONCE_COOKIE,
  NONCE_HASH,
  NOW,
  OWNER,
  sha256Base64Url,
  TUNNEL_HOST,
  World,
} from "./support/world.ts";

const STATE_COOKIE = "__Host-tunnel-login";
const LOGIN_SESSION_COOKIE = "__Host-tunnel-login-session";
const SESSION_COOKIE = "__Host-tunnel-session";
const NONCE_COOKIE_NAME = "__Host-tunnel-nonce";
const RETURN_TO = `https://${TUNNEL_HOST}/docs/a?b=1`;
const verificationKeys = [testKeys.current, testKeys.previous];

function expectGenericPage(response: AuthResponse): void {
  expect([403, 404, 500]).toContain(response.statusCode);
  expect(response.headers.location).toBeUndefined();
  expect(response.headers["content-type"]).toContain("text/html");
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.cookies.every((cookie) => /Max-Age=0|Max-Age=300|Max-Age=600/.test(cookie))).toBe(
    true,
  );
  expect(response.body).not.toMatch(/@|state|nonce|grant|token|allow|google|cognito|error:/i);
}

async function startLogin(world: World, returnTo = RETURN_TO) {
  const response = await world.handle({
    path: "/login",
    query: { return_to: returnTo, nh: NONCE_HASH },
  });
  return response;
}

async function loginThroughIdp(world: World) {
  const login = await startLogin(world);
  const state = world.identity.authorizeCalls.at(-1)!.state;
  const callback = await world.handle({
    path: "/callback",
    query: { code: "code-1", state },
    cookies: [cookiePair(login, STATE_COOKIE)!],
  });
  return { login, state, callback };
}

function grantFrom(callback: AuthResponse) {
  const location = new URL(callback.headers.location!);
  const token = location.searchParams.get("g")!;
  return { location, token, claims: verifyToken("grant", token, verificationKeys, NOW) };
}

describe("ingress", () => {
  it("rejects a missing or wrong secret before any other work", async () => {
    for (const headers of [{}, { "x-tunnel-ingress": "wrong" }]) {
      const world = new World();
      const response = await world.handle({ path: "/login", trusted: false, headers });
      expect(response.statusCode).toBe(403);
      expect(world.untouched).toBe(true);
    }
  });

  it("fails closed when the secret cannot be loaded", async () => {
    const world = new World();
    world.secretsFail = true;
    const response = await world.handle({ path: "/login" });
    expect(response.statusCode).toBe(500);
    expect(world.untouched).toBe(true);
  });

  it("answers non-GET with 405 and does no work", async () => {
    for (const method of ["POST", "PUT", "DELETE", "HEAD", "OPTIONS"]) {
      const world = new World();
      const response = await world.handle({ path: "/_tunnel/grant", method });
      expect(response.statusCode).toBe(405);
      expect(response.headers.allow).toBe("GET");
      expect(world.untouched).toBe(true);
    }
  });

  it("answers an unknown route with the generic page", async () => {
    const world = new World();
    expectGenericPage(await world.handle({ path: "/nope" }));
  });
});

describe("login", () => {
  it("starts Authorization Code with PKCE S256 and a state bound to a host-only cookie", async () => {
    const world = new World();
    const response = await startLogin(world);

    expect(response.statusCode).toBe(302);
    const [params] = world.identity.authorizeCalls;
    expect(response.headers.location).toBe(
      `https://idp.example.test/authorize?state=${params!.state}`,
    );
    expect(params!.redirectUri).toBe(`https://${LOGIN_HOST}/callback`);
    expect(params!.state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(params!.codeChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(response.cookies).toHaveLength(1);
    expect(response.cookies[0]).toMatch(
      /^__Host-tunnel-login=[A-Za-z0-9_-]+; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=600$/,
    );
  });

  it("uses a fresh state and verifier every time", async () => {
    const world = new World();
    await startLogin(world);
    await startLogin(world);
    const [first, second] = world.identity.authorizeCalls;
    expect(first!.state).not.toBe(second!.state);
    expect(first!.codeChallenge).not.toBe(second!.codeChallenge);
  });

  it.each([
    ["missing", undefined],
    ["other parent", "https://demo.t.example.org/"],
    ["apex", "https://t.example.test/"],
    ["auth host", `https://${LOGIN_HOST}/`],
    ["userinfo", "https://x@demo.t.example.test/"],
    ["port", "https://demo.t.example.test:444/"],
    ["http", "http://demo.t.example.test/"],
    ["protocol-relative path", "https://demo.t.example.test//evil.test"],
  ])("lands on the generic page for a %s return_to", async (_label, returnTo) => {
    const world = new World();
    const query: Record<string, string> = { nh: NONCE_HASH };
    if (returnTo !== undefined) query.return_to = returnTo;
    expectGenericPage(await world.handle({ path: "/login", query }));
    expect(world.identity.authorizeCalls).toHaveLength(0);
  });

  it.each([undefined, "", "short", "!".repeat(43), `${NONCE_HASH}x`])(
    "lands on the generic page for nonce hash %s",
    async (nh) => {
      const world = new World();
      const query: Record<string, string> = { return_to: RETURN_TO };
      if (nh !== undefined) query.nh = nh;
      expectGenericPage(await world.handle({ path: "/login", query }));
    },
  );
});

describe("callback", () => {
  it("issues a Grant for a visitor on the Allow-list and starts a login session", async () => {
    const world = new World();
    const { callback } = await loginThroughIdp(world);

    expect(callback.statusCode).toBe(302);
    const { location, claims } = grantFrom(callback);
    expect(location.origin).toBe(`https://${TUNNEL_HOST}`);
    expect(location.pathname).toBe("/_tunnel/grant");
    expect(location.searchParams.get("to")).toBe("/docs/a?b=1");
    expect(claims).toMatchObject({
      e: "visitor@example.test",
      h: TUNNEL_HOST,
      n: NONCE_HASH,
      x: NOW + 60,
    });
    expect(claims!.j).toMatch(/^[A-Za-z0-9_-]{22}$/);

    const loginSession = verifyToken(
      "session",
      cookieValue(callback, LOGIN_SESSION_COOKIE),
      verificationKeys,
      NOW,
    );
    expect(loginSession).toEqual({ e: "visitor@example.test", h: LOGIN_HOST, x: NOW + 12 * 3600 });
  });

  it("sends the PKCE verifier matching the challenge and clears the state cookie", async () => {
    const world = new World();
    const { callback } = await loginThroughIdp(world);

    const codeChallenge = world.identity.authorizeCalls[0]!.codeChallenge;
    const [exchange] = world.identity.exchangeCalls;
    expect(exchange!.code).toBe("code-1");
    expect(exchange!.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    expect(sha256Base64Url(exchange!.codeVerifier)).toBe(codeChallenge);
    expect(callback.cookies).toContain(
      `${STATE_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`,
    );
  });

  it("normalises the email's case before the Allow-list check", async () => {
    const world = new World();
    world.identity.emailToReturn = "Visitor@Example.TEST";
    const { callback } = await loginThroughIdp(world);
    expect(grantFrom(callback).claims!.e).toBe("visitor@example.test");
  });

  it("always allows the Owner, even when not on the Allow-list", async () => {
    const world = new World();
    world.allowed.clear();
    world.identity.emailToReturn = OWNER.toUpperCase();
    const { callback } = await loginThroughIdp(world);
    expect(callback.statusCode).toBe(302);
    expect(grantFrom(callback).claims!.e).toBe(OWNER);
  });

  it("gives the generic page and no Grant or session to an email off the Allow-list", async () => {
    const world = new World();
    world.identity.emailToReturn = "stranger@example.test";
    const { callback } = await loginThroughIdp(world);
    expectGenericPage(callback);
    expect(cookiePair(callback, LOGIN_SESSION_COOKIE)).toBeUndefined();
    expect(callback.body).not.toContain("g=");
  });

  it("rejects an unverified or failed exchange", async () => {
    const world = new World();
    world.identity.emailToReturn = undefined;
    const { callback } = await loginThroughIdp(world);
    expectGenericPage(callback);
    expect(cookiePair(callback, LOGIN_SESSION_COOKIE)).toBeUndefined();
  });

  it("rejects a state that differs from the cookie, before exchanging the code", async () => {
    const world = new World();
    const login = await startLogin(world);
    const callback = await world.handle({
      path: "/callback",
      query: { code: "c", state: "x".repeat(43) },
      cookies: [cookiePair(login, STATE_COOKIE)!],
    });
    expectGenericPage(callback);
    expect(world.identity.exchangeCalls).toHaveLength(0);
  });

  it("rejects a callback with no state cookie or no code", async () => {
    const world = new World();
    const login = await startLogin(world);
    const state = world.identity.authorizeCalls[0]!.state;
    expectGenericPage(await world.handle({ path: "/callback", query: { code: "c", state } }));
    expectGenericPage(
      await world.handle({
        path: "/callback",
        query: { state },
        cookies: [cookiePair(login, STATE_COOKIE)!],
      }),
    );
    expect(world.identity.exchangeCalls).toHaveLength(0);
  });

  it("rejects a tampered state cookie", async () => {
    const world = new World();
    await startLogin(world);
    const state = world.identity.authorizeCalls[0]!.state;
    for (const cookie of [`${STATE_COOKIE}=garbage`, `${STATE_COOKIE}=`, `${STATE_COOKIE}=e30`]) {
      expectGenericPage(
        await world.handle({ path: "/callback", query: { code: "c", state }, cookies: [cookie] }),
      );
    }
  });

  it("revalidates the stored return_to instead of trusting the cookie", async () => {
    const world = new World();
    const evil = Buffer.from(
      JSON.stringify({
        s: "s".repeat(43),
        v: "v".repeat(43),
        r: "https://evil.test/",
        n: NONCE_HASH,
      }),
    ).toString("base64url");
    const callback = await world.handle({
      path: "/callback",
      query: { code: "c", state: "s".repeat(43) },
      cookies: [`${STATE_COOKIE}=${evil}`],
    });
    expectGenericPage(callback);
  });

  it("fails closed when the signing key cannot be read", async () => {
    const world = new World();
    const login = await startLogin(world);
    world.keysFail = true;
    const callback = await world.handle({
      path: "/callback",
      query: { code: "c", state: world.identity.authorizeCalls[0]!.state },
      cookies: [cookiePair(login, STATE_COOKIE)!],
    });
    expect(callback.statusCode).toBe(500);
    expect(callback.headers.location).toBeUndefined();
    expect(cookiePair(callback, LOGIN_SESSION_COOKIE)).toBeUndefined();
  });
});

describe("login with an existing login-host session", () => {
  async function sessionCookie(world: World) {
    const { callback } = await loginThroughIdp(world);
    return `${LOGIN_SESSION_COOKIE}=${cookieValue(callback, LOGIN_SESSION_COOKIE)}`;
  }

  it("skips the identity provider and issues a Grant for another host", async () => {
    const world = new World();
    const cookie = await sessionCookie(world);
    world.identity.authorizeCalls.length = 0;

    const response = await world.handle({
      path: "/login",
      query: { return_to: "https://other.t.example.test/x", nh: NONCE_HASH },
      cookies: [cookie],
    });
    expect(response.statusCode).toBe(302);
    expect(new URL(response.headers.location!).origin).toBe("https://other.t.example.test");
    expect(world.identity.authorizeCalls).toHaveLength(0);
  });

  it("checks the Allow-list again", async () => {
    const world = new World();
    const cookie = await sessionCookie(world);
    world.allowed.clear();
    const response = await world.handle({
      path: "/login",
      query: { return_to: RETURN_TO, nh: NONCE_HASH },
      cookies: [cookie],
    });
    expectGenericPage(response);
  });

  it("ignores an expired login session", async () => {
    const world = new World();
    const cookie = await sessionCookie(world);
    world.now = NOW + 12 * 3600;
    const response = await world.handle({
      path: "/login",
      query: { return_to: RETURN_TO, nh: NONCE_HASH },
      cookies: [cookie],
    });
    expect(response.headers.location).toContain("idp.example.test");
  });

  it("does not accept a Tunnel Session issued for another host", async () => {
    const world = new World();
    const grantResponse = await grantRoute(world);
    const tunnelSession = `${LOGIN_SESSION_COOKIE}=${cookieValue(grantResponse, SESSION_COOKIE)}`;
    const response = await world.handle({
      path: "/login",
      query: { return_to: RETURN_TO, nh: NONCE_HASH },
      cookies: [tunnelSession],
    });
    expect(response.headers.location).toContain("idp.example.test");
  });
});

async function issuedGrant(world: World, overrides: { host?: string } = {}) {
  const { callback } = await loginThroughIdp(world);
  return { callback, ...grantFrom(callback), host: overrides.host ?? TUNNEL_HOST };
}

async function grantRoute(
  world: World,
  options: {
    token?: string;
    to?: string | null;
    host?: string | null;
    nonce?: string | null;
  } = {},
) {
  const token = options.token ?? (await issuedGrant(world)).token;
  const query: Record<string, string> = { g: token };
  if (options.to !== null) query.to = options.to ?? "/docs/a?b=1";
  const nonce = options.nonce === undefined ? NONCE_COOKIE : options.nonce;
  return world.handle({
    path: "/_tunnel/grant",
    query,
    headers: { "x-tunnel-host": options.host === null ? undefined : (options.host ?? TUNNEL_HOST) },
    cookies: nonce === null ? undefined : [`${NONCE_COOKIE_NAME}=${nonce}`],
  });
}

describe("grant route", () => {
  it("sets the Session with exact attributes, clears the nonce and redirects to `to`", async () => {
    const world = new World();
    const response = await grantRoute(world);

    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe("/docs/a?b=1");
    expect(response.headers["cache-control"]).toBe("no-store");
    const sessionToken = cookieValue(response, SESSION_COOKIE);
    expect(response.cookies).toContain(
      `${SESSION_COOKIE}=${sessionToken}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=43200`,
    );
    expect(response.cookies).toContain(
      `${NONCE_COOKIE_NAME}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`,
    );
    expect(verifyToken("session", sessionToken, verificationKeys, NOW)).toEqual({
      e: "visitor@example.test",
      h: TUNNEL_HOST,
      x: NOW + 43200,
    });
  });

  it("consumes the jti once, with a TTL two minutes after the Grant expires", async () => {
    const world = new World();
    const { token, claims } = await issuedGrant(world);
    const first = await grantRoute(world, { token });
    const second = await grantRoute(world, { token });

    expect(first.statusCode).toBe(302);
    expectGenericPage(second);
    expect(cookiePair(second, SESSION_COOKIE)).toBeUndefined();
    expect(world.consumeCalls[0]).toEqual({ jti: claims!.j, expiresAt: claims!.x + 120 });
  });

  it("does not spend the jti when an earlier check fails", async () => {
    const world = new World();
    const { token } = await issuedGrant(world);
    await grantRoute(world, { token, nonce: "wrong" });
    await grantRoute(world, { token, host: "other.t.example.test" });
    expect(world.consumeCalls).toHaveLength(0);
  });

  it("rejects a Grant for another host", async () => {
    const world = new World();
    expectGenericPage(await grantRoute(world, { host: "other.t.example.test" }));
  });

  it("takes the host only from x-tunnel-host, never from Host", async () => {
    const world = new World();
    const { token } = await issuedGrant(world);
    const response = await world.handle({
      path: "/_tunnel/grant",
      query: { g: token, to: "/" },
      headers: { host: TUNNEL_HOST, "x-forwarded-host": TUNNEL_HOST },
      cookies: [`${NONCE_COOKIE_NAME}=${NONCE_COOKIE}`],
    });
    expectGenericPage(response);
  });

  it.each(["auth.t.example.test", "t.example.test", "example.test", "a.b.t.example.test"])(
    "rejects the invalid tunnel host %s",
    async (host) => {
      const world = new World();
      expectGenericPage(await grantRoute(world, { host }));
    },
  );

  it("rejects an expired Grant (60 s, no skew)", async () => {
    const world = new World();
    const { token } = await issuedGrant(world);
    world.now = NOW + 59;
    expect((await grantRoute(world, { token })).statusCode).toBe(302);

    const second = new World();
    const grant = await issuedGrant(second);
    second.now = NOW + 60;
    expectGenericPage(await grantRoute(second, { token: grant.token }));
  });

  it("rejects a nonce that does not hash to n, or none at all", async () => {
    for (const nonce of ["wrong", "", null]) {
      const world = new World();
      expectGenericPage(await grantRoute(world, { nonce }));
    }
  });

  it("rejects a Session or a forged token presented as a Grant", async () => {
    const world = new World();
    const first = await grantRoute(world);
    const sessionToken = cookieValue(first, SESSION_COOKIE);
    expectGenericPage(await grantRoute(world, { token: sessionToken }));
    expectGenericPage(await grantRoute(world, { token: "v1.a.b" }));
    expectGenericPage(await grantRoute(world, { token: "" }));
  });

  it.each([
    ["double slash", "//evil.test"],
    ["backslash", "/\\evil.test"],
    ["absolute", "https://evil.test/"],
    ["control character", "/a\nb"],
    ["tab", "/\t/evil.test"],
    ["over-long", `/${"a".repeat(3000)}`],
    ["empty", ""],
    ["missing", null],
  ])("lands on the generic page for a %s `to`", async (_label, to) => {
    const world = new World();
    const response = await grantRoute(world, { to });
    expectGenericPage(response);
    expect(cookiePair(response, SESSION_COOKIE)).toBeUndefined();
  });

  it("never spends the jti for a bad `to`", async () => {
    const world = new World();
    await grantRoute(world, { to: "//evil.test" });
    expect(world.consumeCalls).toHaveLength(0);
  });

  it("fails closed when the signing key cannot be read", async () => {
    const world = new World();
    const { token } = await issuedGrant(world);
    world.keysFail = true;
    const response = await grantRoute(world, { token });
    expect(response.statusCode).toBe(500);
    expect(cookiePair(response, SESSION_COOKIE)).toBeUndefined();
  });

  it("answers a repeated g or to parameter with the generic page", async () => {
    const world = new World();
    const { token } = await issuedGrant(world);
    const response = await world.handle({
      path: "/_tunnel/grant",
      rawQueryString: `g=${token}&to=/&to=//evil.test`,
      headers: { "x-tunnel-host": TUNNEL_HOST },
      cookies: [`${NONCE_COOKIE_NAME}=${NONCE_COOKIE}`],
    });
    expectGenericPage(response);
  });
});

describe("Session lifetime", () => {
  it("carries the login session's expiry in the Grant and ends the Session there", async () => {
    const world = new World();
    const { callback, claims } = await issuedGrant(world);
    const loginSession = verifyToken(
      "session",
      cookieValue(callback, LOGIN_SESSION_COOKIE),
      verificationKeys,
      NOW,
    );
    expect(claims!.l).toBe(loginSession!.x);
    expect(claims!.l).toBe(NOW + 12 * 3600);

    world.now = NOW + 30;
    const response = await grantRoute(world, { token: grantFrom(callback).token });
    const sessionToken = cookieValue(response, SESSION_COOKIE);
    expect(verifyToken("session", sessionToken, verificationKeys, world.now)!.x).toBe(claims!.l);
    expect(response.cookies).toContain(
      `${SESSION_COOKIE}=${sessionToken}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${12 * 3600 - 30}`,
    );
  });

  it("never extends the login session when it is reused for another host", async () => {
    const world = new World();
    const { callback, claims: first } = await issuedGrant(world);
    const cookie = `${LOGIN_SESSION_COOKIE}=${cookieValue(callback, LOGIN_SESSION_COOKIE)}`;

    world.now = NOW + 3 * 3600;
    const reused = await world.handle({
      path: "/login",
      query: { return_to: "https://other.t.example.test/", nh: NONCE_HASH },
      cookies: [cookie],
    });
    expect(grantFrom(reused).claims!.l).toBe(first!.l);
  });

  it.each([
    ["past", NOW - 1],
    ["now", NOW],
  ])(
    "rejects a signed Grant whose login expiry is %s, without spending the jti",
    async (_label, l) => {
      const world = new World();
      const token = signToken(
        "grant",
        {
          e: "visitor@example.test",
          h: TUNNEL_HOST,
          n: NONCE_HASH,
          x: NOW + 60,
          j: "jti-x",
          l,
        } as never,
        testKeys.current,
      );
      expectGenericPage(await grantRoute(world, { token }));
      expect(world.consumeCalls).toHaveLength(0);
    },
  );

  it("rejects a Grant with no login expiry", async () => {
    const world = new World();
    const token = signToken(
      "grant",
      {
        e: "visitor@example.test",
        h: TUNNEL_HOST,
        n: NONCE_HASH,
        x: NOW + 60,
        j: "jti-x",
      } as never,
      testKeys.current,
    );
    expectGenericPage(await grantRoute(world, { token }));
  });
});

describe("logout", () => {
  it("clears a Tunnel host's Session and redirects to /", async () => {
    const world = new World();
    const response = await world.handle({
      path: "/_tunnel/logout",
      headers: { "x-tunnel-host": TUNNEL_HOST },
    });
    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe("/");
    expect(response.cookies).toEqual([
      `${SESSION_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`,
    ]);
  });

  it("does not clear anything for an invalid host", async () => {
    const world = new World();
    const response = await world.handle({
      path: "/_tunnel/logout",
      headers: { "x-tunnel-host": "auth.t.example.test" },
    });
    expectGenericPage(response);
    expect(response.cookies).toEqual([]);
  });

  it("clears the login session and sends the Visitor to the originating host's logout", async () => {
    const world = new World();
    const response = await world.handle({
      path: "/logout",
      query: { return_to: RETURN_TO },
    });
    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe(`https://${TUNNEL_HOST}/_tunnel/logout`);
    expect(response.cookies).toEqual([
      `${LOGIN_SESSION_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`,
    ]);
  });

  it("still clears the login session when return_to is missing or invalid, without redirecting", async () => {
    for (const query of [{} as Record<string, string>, { return_to: "https://evil.test/" }]) {
      const world = new World();
      const response = await world.handle({ path: "/logout", query });
      expect(response.statusCode).toBe(200);
      expect(response.headers.location).toBeUndefined();
      expect(response.cookies).toHaveLength(1);
    }
  });
});

describe("cookies and redirects across every route", () => {
  it("never sets a Domain attribute and never redirects off a Tunnel host or the path", async () => {
    const world = new World();
    const { login, callback } = await loginThroughIdp(world);
    const grant = await grantRoute(world);
    const logout = await world.handle({
      path: "/_tunnel/logout",
      headers: { "x-tunnel-host": TUNNEL_HOST },
    });
    const loginLogout = await world.handle({ path: "/logout", query: { return_to: RETURN_TO } });

    for (const response of [login, callback, grant, logout, loginLogout]) {
      for (const cookie of response.cookies) expect(cookie).not.toMatch(/domain/i);
      for (const cookie of response.cookies) expect(cookie).toMatch(/^__Host-/);
    }
    const hosts = [callback, loginLogout].map(
      (response) => new URL(response.headers.location!).host,
    );
    expect(hosts).toEqual([TUNNEL_HOST, TUNNEL_HOST]);
  });
});

describe("generic errors and logs", () => {
  it("returns the same page body for every failure, with no detail", async () => {
    const world = new World();
    const bodies = new Set<string>();
    const granted = await grantRoute(world, { nonce: "wrong" });
    world.identity.emailToReturn = "stranger@example.test";
    bodies.add((await loginThroughIdp(world)).callback.body);
    bodies.add((await world.handle({ path: "/login" })).body);
    bodies.add(granted.body);
    bodies.add((await world.handle({ path: "/nope" })).body);
    expect(bodies.size).toBe(1);
  });

  it("keeps tokens, cookies, queries, codes, keys and emails out of the logs", async () => {
    const world = new World();
    const { token } = await issuedGrant(world);
    const grant = await grantRoute(world, { token });
    await grantRoute(world, { token });
    world.identity.emailToReturn = "stranger@example.test";
    await loginThroughIdp(world);
    world.keysFail = true;
    await world.handle({ path: "/login", query: { return_to: RETURN_TO, nh: NONCE_HASH } });
    world.keysFail = false;
    await world.handle({ path: "/login", trusted: false });
    await world.handle({ path: "/logout", query: { return_to: RETURN_TO } });

    const text = logText(world);
    expect(world.logs.length).toBeGreaterThan(0);
    for (const secret of [
      token,
      cookieValue(grant, SESSION_COOKIE),
      NONCE_COOKIE,
      NONCE_HASH,
      "code-1",
      world.identity.authorizeCalls[0]!.state,
      testKeys.current.toString("base64"),
      testKeys.current.toString("base64url"),
      "visitor@example.test",
      "stranger@example.test",
      "?",
      "g=",
      "return_to",
      "ingress-secret",
    ]) {
      expect(text).not.toContain(secret);
    }
  });
});

describe("login-host routes ignore Tunnel-host headers", () => {
  const forged = { "x-tunnel-host": "other.t.example.test", "x-tunnel-user": "owner@example.test" };

  it("changes nothing on /login, /callback and /logout", async () => {
    const plain = new World();
    const spoofed = new World();
    const query = { return_to: RETURN_TO, nh: NONCE_HASH };

    const [loginPlain, loginSpoofed] = [
      await plain.handle({ path: "/login", query }),
      await spoofed.handle({ path: "/login", query, headers: forged }),
    ];
    expect(loginSpoofed).toEqual(loginPlain);

    const state = plain.identity.authorizeCalls[0]!.state;
    const callbackRequest = {
      path: "/callback",
      query: { code: "code-1", state },
      cookies: [cookiePair(loginPlain, STATE_COOKIE)!],
    };
    const [callbackPlain, callbackSpoofed] = [
      await plain.handle(callbackRequest),
      await spoofed.handle({ ...callbackRequest, headers: forged }),
    ];
    expect(callbackSpoofed).toEqual(callbackPlain);

    const logoutRequest = { path: "/logout", query: { return_to: RETURN_TO } };
    expect(await spoofed.handle({ ...logoutRequest, headers: forged })).toEqual(
      await plain.handle(logoutRequest),
    );
  });
});

describe("callback failures clear the login state cookie", () => {
  it("also when an unexpected error reaches the outer handler", async () => {
    const world = new World();
    const login = await startLogin(world);
    world.keysFail = true;
    const response = await world.handle({
      path: "/callback",
      query: { code: "c", state: world.identity.authorizeCalls[0]!.state },
      cookies: [cookiePair(login, STATE_COOKIE)!],
    });
    expect(response.statusCode).toBe(500);
    expect(response.cookies).toEqual([
      `${STATE_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`,
    ]);
  });

  it("also when the identity provider throws", async () => {
    const world = new World();
    const login = await startLogin(world);
    world.identity.exchange = async () => {
      throw new Error("timeout");
    };
    const response = await world.handle({
      path: "/callback",
      query: { code: "c", state: world.identity.authorizeCalls[0]!.state },
      cookies: [cookiePair(login, STATE_COOKIE)!],
    });
    expect(response.statusCode).toBe(500);
    expect(response.cookies).toContain(
      `${STATE_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`,
    );
  });
});

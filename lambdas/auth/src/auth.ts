import { createHash, timingSafeEqual } from "node:crypto";
import {
  clearCookie,
  LOGIN_SESSION_COOKIE,
  LOGIN_STATE_COOKIE,
  NONCE_COOKIE,
  readCookie,
  SESSION_COOKIE,
  setCookie,
} from "./cookies.ts";
import { isLocalPath, parseReturnTo, tunnelHostFrom, type ReturnTarget } from "./hosts.ts";
import { GENERIC_PAGE, SIGNED_OUT_PAGE } from "./pages.ts";
import type { AuthDeps } from "./ports.ts";
import { isTrustedRequest } from "./secret.ts";
import { grantMatchesRequest, signToken, verifyToken } from "./tokens.ts";

/** The subset of the Function URL payload (format 2.0) the Auth Lambda reads. */
export interface AuthEvent {
  rawPath: string;
  /** Without the leading `?`. */
  rawQueryString: string;
  headers: Record<string, string | undefined>;
  cookies?: string[];
  requestContext: { http: { method: string } };
}

export interface AuthResponse {
  statusCode: number;
  headers: Record<string, string>;
  cookies: string[];
  body: string;
}

const SESSION_SECONDS = 12 * 60 * 60;
const GRANT_SECONDS = 60;
const JTI_RETENTION_SECONDS = 2 * 60;
const LOGIN_STATE_SECONDS = 10 * 60;
const NONCE_NAME_PATTERN = /^[A-Za-z0-9_-]{43}$/;

type Route = (event: AuthEvent, deps: AuthDeps) => Promise<AuthResponse>;

const ROUTES: Record<string, { name: string; handle: Route }> = {
  "/login": { name: "login", handle: login },
  "/callback": { name: "callback", handle: callback },
  "/logout": { name: "logout", handle: loginHostLogout },
  "/_tunnel/grant": { name: "grant", handle: grant },
  "/_tunnel/logout": { name: "tunnel_logout", handle: tunnelLogout },
};

/**
 * Ingress is checked before anything else, and any unexpected failure ends in the generic page with no
 * Grant or Session: signing keys and the registry are never assumed available.
 */
export async function handleAuthRequest(event: AuthEvent, deps: AuthDeps): Promise<AuthResponse> {
  try {
    const secrets = await deps.loadSecrets();
    if (!isTrustedRequest(event.headers[deps.secretHeader], secrets)) {
      deps.log({ outcome: "untrusted" });
      return respond(403, "text/plain; charset=utf-8", "forbidden");
    }
    if (event.requestContext.http.method !== "GET") {
      return {
        ...respond(405, "text/plain; charset=utf-8", "method not allowed"),
        headers: { ...baseHeaders("text/plain; charset=utf-8"), allow: "GET" },
      };
    }
    const route = ROUTES[event.rawPath];
    if (!route) return denied(deps, "unknown", "no_route", 404);
    return await route.handle(event, deps);
  } catch (error) {
    deps.log({ outcome: "error", error: error instanceof Error ? error.name : "unknown" });
    return respond(500, "text/html; charset=utf-8", GENERIC_PAGE);
  }
}

async function login(event: AuthEvent, deps: AuthDeps): Promise<AuthResponse> {
  const params = new URLSearchParams(event.rawQueryString);
  const target = parseReturnTo(single(params, "return_to") ?? "", deps.parentDomain);
  const nonceHash = single(params, "nh");
  if (!target || !nonceHash || !NONCE_NAME_PATTERN.test(nonceHash)) {
    return denied(deps, "login", "bad_target");
  }

  const keys = await verificationKeys(deps);
  const loginSession = verifyToken(
    "session",
    readCookie(event.cookies, LOGIN_SESSION_COOKIE) ?? "",
    keys,
    deps.clock.nowSeconds(),
  );
  if (loginSession?.h === deps.loginHost) {
    return grantRedirect(deps, "login", loginSession.e, target, nonceHash, []);
  }

  const state = randomToken(deps);
  const codeVerifier = randomToken(deps);
  const stored = {
    s: state,
    v: codeVerifier,
    r: `https://${target.host}${target.pathAndQuery}`,
    n: nonceHash,
  };
  const location = deps.identity.authorizeUrl({
    state,
    codeChallenge: createHash("sha256").update(codeVerifier).digest("base64url"),
    redirectUri: callbackUri(deps),
  });
  deps.log({ route: "login", outcome: "redirect_idp" });
  return redirect(location, [
    setCookie(
      LOGIN_STATE_COOKIE,
      Buffer.from(JSON.stringify(stored)).toString("base64url"),
      LOGIN_STATE_SECONDS,
    ),
  ]);
}

async function callback(event: AuthEvent, deps: AuthDeps): Promise<AuthResponse> {
  const clearState = [clearCookie(LOGIN_STATE_COOKIE)];
  const params = new URLSearchParams(event.rawQueryString);
  const stored = parseLoginState(readCookie(event.cookies, LOGIN_STATE_COOKIE), deps);
  const state = single(params, "state");
  const code = single(params, "code");
  if (!stored || state === undefined || !constantTimeEqual(state, stored.state)) {
    return denied(deps, "callback", "state_mismatch", 403, clearState);
  }
  if (!code) return denied(deps, "callback", "no_code", 403, clearState);

  const email = (
    await deps.identity.exchange({
      code,
      codeVerifier: stored.codeVerifier,
      redirectUri: callbackUri(deps),
    })
  )?.toLowerCase();
  if (!email) return denied(deps, "callback", "unverified", 403, clearState);

  const loginSession = signToken(
    "session",
    { e: email, h: deps.loginHost, x: deps.clock.nowSeconds() + SESSION_SECONDS },
    await deps.keys.current(),
  );
  return grantRedirect(deps, "callback", email, stored.target, stored.nonceHash, [
    ...clearState,
    setCookie(LOGIN_SESSION_COOKIE, loginSession, SESSION_SECONDS),
  ]);
}

async function grant(event: AuthEvent, deps: AuthDeps): Promise<AuthResponse> {
  const host = tunnelHostFrom(event.headers["x-tunnel-host"] ?? "", deps.parentDomain);
  const params = new URLSearchParams(event.rawQueryString);
  const token = single(params, "g");
  const to = single(params, "to");
  if (!host) return denied(deps, "grant", "bad_host");
  if (!token || to === undefined || !isLocalPath(to)) return denied(deps, "grant", "bad_target");

  const now = deps.clock.nowSeconds();
  const claims = verifyToken("grant", token, await verificationKeys(deps), now);
  if (!claims || !grantMatchesRequest(claims, host, readCookie(event.cookies, NONCE_COOKIE))) {
    return denied(deps, "grant", "invalid_grant");
  }
  if (!(await deps.registry.consumeJti(claims.j, claims.x + JTI_RETENTION_SECONDS))) {
    return denied(deps, "grant", "replayed");
  }

  const session = signToken(
    "session",
    { e: claims.e, h: host, x: now + SESSION_SECONDS },
    await deps.keys.current(),
  );
  deps.log({ route: "grant", outcome: "ok" });
  return redirect(to, [
    setCookie(SESSION_COOKIE, session, SESSION_SECONDS),
    clearCookie(NONCE_COOKIE),
  ]);
}

async function tunnelLogout(event: AuthEvent, deps: AuthDeps): Promise<AuthResponse> {
  if (!tunnelHostFrom(event.headers["x-tunnel-host"] ?? "", deps.parentDomain)) {
    return denied(deps, "tunnel_logout", "bad_host");
  }
  deps.log({ route: "tunnel_logout", outcome: "ok" });
  return redirect("/", [clearCookie(SESSION_COOKIE)]);
}

async function loginHostLogout(event: AuthEvent, deps: AuthDeps): Promise<AuthResponse> {
  const params = new URLSearchParams(event.rawQueryString);
  const target = parseReturnTo(single(params, "return_to") ?? "", deps.parentDomain);
  const cookies = [clearCookie(LOGIN_SESSION_COOKIE)];
  deps.log({ route: "logout", outcome: "ok" });
  if (target) return redirect(`https://${target.host}/_tunnel/logout`, cookies);
  return { ...respond(200, "text/html; charset=utf-8", SIGNED_OUT_PAGE), cookies };
}

/** The Allow-list is enforced here, at issue time; the Owner is always allowed. */
async function grantRedirect(
  deps: AuthDeps,
  route: string,
  email: string,
  target: ReturnTarget,
  nonceHash: string,
  cookies: string[],
): Promise<AuthResponse> {
  const allowed =
    email === deps.registry.ownerEmail.toLowerCase() || (await deps.registry.isAllowed(email));
  if (!allowed) return denied(deps, route, "not_allowed", 403, cookies.filter(isClearing));

  const grantToken = signToken(
    "grant",
    {
      e: email,
      h: target.host,
      n: nonceHash,
      x: deps.clock.nowSeconds() + GRANT_SECONDS,
      j: randomToken(deps, 16),
    },
    await deps.keys.current(),
  );
  deps.log({ route, outcome: "grant_issued" });
  const location = `https://${target.host}/_tunnel/grant?g=${grantToken}&to=${encodeURIComponent(target.pathAndQuery)}`;
  return redirect(location, cookies);
}

interface LoginState {
  state: string;
  codeVerifier: string;
  nonceHash: string;
  target: ReturnTarget;
}

/** The cookie is the Visitor's own, so every field is validated again as if it were a query string. */
function parseLoginState(cookie: string | undefined, deps: AuthDeps): LoginState | undefined {
  if (!cookie) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cookie, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  const { s, v, r, n } = (parsed ?? {}) as Record<string, unknown>;
  if (
    typeof s !== "string" ||
    typeof v !== "string" ||
    typeof r !== "string" ||
    typeof n !== "string"
  ) {
    return undefined;
  }
  const target = parseReturnTo(r, deps.parentDomain);
  if (!target || !NONCE_NAME_PATTERN.test(n)) return undefined;
  return { state: s, codeVerifier: v, nonceHash: n, target };
}

async function verificationKeys(deps: AuthDeps): Promise<(Uint8Array | undefined)[]> {
  return [await deps.keys.current(), await deps.keys.previous()];
}

function callbackUri(deps: AuthDeps): string {
  return `https://${deps.loginHost}/callback`;
}

function randomToken(deps: AuthDeps, bytes = 32): string {
  return Buffer.from(deps.random.bytes(bytes)).toString("base64url");
}

function single(params: URLSearchParams, name: string): string | undefined {
  const values = params.getAll(name);
  return values.length === 1 ? values[0] : undefined;
}

function constantTimeEqual(left: string, right: string): boolean {
  const leftDigest = createHash("sha256").update(left).digest();
  const rightDigest = createHash("sha256").update(right).digest();
  return timingSafeEqual(leftDigest, rightDigest);
}

function isClearing(cookie: string): boolean {
  return cookie.endsWith("Max-Age=0");
}

function denied(
  deps: AuthDeps,
  route: string,
  reason: string,
  statusCode = 403,
  cookies: string[] = [],
): AuthResponse {
  deps.log({ route, outcome: reason });
  return { ...respond(statusCode, "text/html; charset=utf-8", GENERIC_PAGE), cookies };
}

function redirect(location: string, cookies: string[]): AuthResponse {
  return {
    statusCode: 302,
    headers: { ...baseHeaders("text/plain; charset=utf-8"), location },
    cookies,
    body: "",
  };
}

function respond(statusCode: number, contentType: string, body: string): AuthResponse {
  return { statusCode, headers: baseHeaders(contentType), cookies: [], body };
}

function baseHeaders(contentType: string): Record<string, string> {
  return {
    "content-type": contentType,
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  };
}

// CloudFront viewer-request Function for the Tunnel distribution (cloudfront-js-2.0).
// Token and cookie formats: docs/auth-tokens.md. Everything here fails closed.
const crypto = require("crypto");
const cf = require("cloudfront");
const Buffer = require("buffer").Buffer;

// Replaced by CDK at synth time so the repository carries no real domain.
const TUNNEL_DOMAIN = "__TUNNEL_DOMAIN__";

const SESSION_COOKIE = "__Host-tunnel-session";
const NONCE_COOKIE = "__Host-tunnel-nonce";
const NONCE_ATTRIBUTES = "Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=300";
const SESSION_MAC_DOMAIN = "tunnel-session-v1";
const NONCE_MAC_DOMAIN = "tunnel-nonce-v1";
const MIN_KEY_BYTES = 32;
const AUTH_ROUTES = ["/_tunnel/grant", "/_tunnel/logout"];
// Served from S3 only, so a Visitor without a Session can still load a page's styles.
const PUBLIC_ASSET_PATH = /^\/_tunnel\/assets\/[A-Za-z0-9._\/-]*$/;
const SAFE_METHODS = ["GET", "HEAD", "OPTIONS"];
// The bridge trusts the x-tunnel-* ones. All are removed, never believed.
const UNTRUSTED_HEADERS = [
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
const TOKEN_SEGMENT = /^[A-Za-z0-9_-]+$/;
// Same rule as the bridge's NAME_PATTERN: 3 to 32 characters, no edge hyphens.
const TUNNEL_NAME = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;
const EMAIL = /^[\x21-\x7e]+$/;
const MAX_EMAIL_LENGTH = 254;

function jsonReply(statusCode, statusDescription, error) {
  return {
    statusCode: statusCode,
    statusDescription: statusDescription,
    headers: {
      "content-type": { value: "application/json" },
      "cache-control": { value: "no-store" },
    },
    body: JSON.stringify({ error: error }),
  };
}

function toBase64Url(base64) {
  return base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text) {
  const base64 = text.replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(base64 + "===".slice((base64.length + 3) % 4), "base64");
}

function macOf(key, message) {
  return toBase64Url(crypto.createHmac("sha256", key).update(message).digest("base64"));
}

// No early exit on the first differing character. Lengths are public.
function constantTimeEquals(left, right) {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let i = 0; i < left.length; i++) {
    difference |= left.charCodeAt(i) ^ right.charCodeAt(i);
  }
  return difference === 0;
}

// Canonical base64 only (the round trip must reproduce the stored text), the same
// rule as decodeKey in lambdas/auth/src/kvs-signing-keys.ts.
function decodeKey(encoded) {
  const key = Buffer.from(encoded, "base64");
  if (key.toString("base64") !== encoded || key.length < MIN_KEY_BYTES) {
    throw new Error("unusable signing key");
  }
  return key;
}

async function currentKey() {
  const encoded = await cf.kvs().get("current");
  return decodeKey(encoded);
}

// Both slots are seeded at creation, so an unusable `previous` is an anomaly:
// it is treated as absent and only costs Sessions signed before the last rotation.
async function previousKey() {
  try {
    const encoded = await cf.kvs().get("previous");
    return decodeKey(encoded);
  } catch (err) {
    return null;
  }
}

function viewerHost(headers) {
  if (!headers.host) return null;
  const host = headers.host.value.toLowerCase().replace(/:\d+$/, "");
  if (host === TUNNEL_DOMAIN) return host;
  const suffix = "." + TUNNEL_DOMAIN;
  if (!host.endsWith(suffix)) return null;
  const name = host.slice(0, host.length - suffix.length);
  return TUNNEL_NAME.test(name) && name.indexOf("xn--") !== 0 ? host : null;
}

function removeUntrustedHeaders(headers) {
  Object.keys(headers).forEach(function (name) {
    if (UNTRUSTED_HEADERS.indexOf(name.toLowerCase()) !== -1) delete headers[name];
  });
}

function sessionClaims(payload) {
  let claims;
  try {
    claims = JSON.parse(fromBase64Url(payload).toString("utf8"));
  } catch (err) {
    return null;
  }
  if (claims === null || typeof claims !== "object" || Array.isArray(claims)) return null;
  if (Object.keys(claims).sort().join() !== "e,h,x") return null;
  const wellTyped =
    typeof claims.e === "string" &&
    claims.e.length <= MAX_EMAIL_LENGTH &&
    EMAIL.test(claims.e) &&
    claims.e === claims.e.toLowerCase() &&
    typeof claims.h === "string" &&
    Number.isInteger(claims.x);
  return wellTyped ? claims : null;
}

// Returns the verified email, or null for any invalid Session.
async function verifiedEmail(cookies, host) {
  const cookie = cookies[SESSION_COOKIE];
  if (!cookie) return null;
  const parts = cookie.value.split(".");
  const wellFormed =
    parts.length === 3 &&
    parts[0] === "v1" &&
    TOKEN_SEGMENT.test(parts[1]) &&
    TOKEN_SEGMENT.test(parts[2]);
  if (!wellFormed) return null;

  const signed = SESSION_MAC_DOMAIN + "\n" + parts[1];
  const key = await currentKey();
  let authentic = constantTimeEquals(macOf(key, signed), parts[2]);
  if (!authentic) {
    const previous = await previousKey();
    authentic = previous !== null && constantTimeEquals(macOf(previous, signed), parts[2]);
  }
  if (!authentic) return null;

  const claims = sessionClaims(parts[1]);
  if (!claims || claims.h !== host) return null;
  const nowSeconds = Math.floor(Date.now() / 1000);
  return nowSeconds < claims.x ? claims.e : null;
}

function isNavigation(headers) {
  const mode = headers["sec-fetch-mode"];
  const accept = headers.accept;
  return (
    (mode !== undefined && mode.value === "navigate") ||
    (accept !== undefined && accept.value.toLowerCase().includes("text/html"))
  );
}

// HITL: whether the runtime hands over query values raw or URL-decoded is
// undocumented. Raw is assumed; if the first-deploy check shows decoded values,
// this is the only place to change (to encodeURIComponent).
function queryComponent(text) {
  return text;
}

function queryOf(querystring) {
  const pairs = [];
  Object.keys(querystring).forEach(function (name) {
    const entry = querystring[name];
    const values = entry.multiValue
      ? entry.multiValue.map(function (item) {
          return item.value;
        })
      : [entry.value];
    values.forEach(function (value) {
      pairs.push(
        value === "" ? queryComponent(name) : queryComponent(name) + "=" + queryComponent(value),
      );
    });
  });
  return pairs.length > 0 ? "?" + pairs.join("&") : "";
}

// CloudFront Functions expose no documented CSPRNG, so the nonce is an HMAC of
// the unique request id under the secret signing key: unpredictable without
// the key and never repeated.
async function loginRedirect(event, host) {
  const requestId = event.context.requestId;
  const key = await currentKey();
  const nonce = macOf(key, NONCE_MAC_DOMAIN + "\n" + requestId);
  const nonceHash = toBase64Url(crypto.createHash("sha256").update(nonce).digest("base64"));
  const request = event.request;
  const returnTo = "https://" + host + request.uri + queryOf(request.querystring);
  return {
    statusCode: 302,
    statusDescription: "Found",
    headers: {
      location: {
        value:
          "https://auth." +
          TUNNEL_DOMAIN +
          "/login?return_to=" +
          encodeURIComponent(returnTo) +
          "&nh=" +
          nonceHash,
      },
      "cache-control": { value: "no-store" },
    },
    cookies: { [NONCE_COOKIE]: { value: nonce, attributes: NONCE_ATTRIBUTES } },
  };
}

function isCrossOrigin(request, host) {
  if (SAFE_METHODS.indexOf(request.method) !== -1) return false;
  const site = request.headers["sec-fetch-site"];
  if (site !== undefined && (site.value === "cross-site" || site.value === "same-site")) {
    return true;
  }
  const origin = request.headers.origin;
  return origin !== undefined && origin.value !== "https://" + host;
}

async function route(event) {
  const request = event.request;
  removeUntrustedHeaders(request.headers);
  const host = viewerHost(request.headers);
  if (!host) return jsonReply(400, "Bad Request", "bad_request");
  request.headers["x-tunnel-host"] = { value: host };

  const skipsSession =
    AUTH_ROUTES.indexOf(request.uri) !== -1 ||
    (PUBLIC_ASSET_PATH.test(request.uri) && request.uri.indexOf("..") === -1);
  if (skipsSession) return request;

  const email = await verifiedEmail(request.cookies, host);
  if (!email) {
    return isNavigation(request.headers)
      ? loginRedirect(event, host)
      : jsonReply(401, "Unauthorized", "unauthenticated");
  }
  if (isCrossOrigin(request, host)) return jsonReply(403, "Forbidden", "forbidden");

  delete request.cookies[SESSION_COOKIE];
  delete request.cookies[NONCE_COOKIE];
  delete request.headers.cookie;
  request.headers["x-tunnel-user"] = { value: email };
  return request;
}

async function handler(event) {
  try {
    return await route(event);
  } catch (err) {
    return jsonReply(503, "Service Unavailable", "unavailable");
  }
}

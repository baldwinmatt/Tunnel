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
const SAFE_METHODS = ["GET", "HEAD", "OPTIONS"];
// The bridge trusts these, so no inbound value may reach an origin.
const OVERWRITTEN_HEADERS = [
  "x-tunnel-host",
  "x-tunnel-user",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-port",
  "x-tunnel-request-id",
];
const TOKEN_SEGMENT = /^[A-Za-z0-9_-]+$/;
const HOST_CHARACTERS = /^[a-z0-9.-]+$/;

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

function decodeKey(encoded) {
  const key = Buffer.from(encoded, "base64");
  if (key.length < MIN_KEY_BYTES) throw new Error("signing key too short");
  return key;
}

// Current first. `previous` is absent until the first rotation.
async function signingKeys() {
  const store = cf.kvs();
  const keys = [decodeKey(await store.get("current"))];
  if (await store.exists("previous")) keys.push(decodeKey(await store.get("previous")));
  return keys;
}

function viewerHost(headers) {
  if (!headers.host) return null;
  const host = headers.host.value.toLowerCase().replace(/:\d+$/, "");
  const inTunnelDomain = host === TUNNEL_DOMAIN || host.endsWith("." + TUNNEL_DOMAIN);
  return inTunnelDomain && HOST_CHARACTERS.test(host) ? host : null;
}

function removeOverwrittenHeaders(headers) {
  for (const name of Object.keys(headers)) {
    if (OVERWRITTEN_HEADERS.includes(name.toLowerCase())) delete headers[name];
  }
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
    claims.e.length > 0 &&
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
  let authentic = false;
  for (const key of await signingKeys()) {
    authentic = constantTimeEquals(macOf(key, signed), parts[2]) || authentic;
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

function queryOf(querystring) {
  const pairs = [];
  for (const name of Object.keys(querystring)) {
    const entry = querystring[name];
    const values = entry.multiValue ? entry.multiValue.map((item) => item.value) : [entry.value];
    for (const value of values) pairs.push(name + "=" + value);
  }
  return pairs.length > 0 ? "?" + pairs.join("&") : "";
}

// CloudFront Functions expose no documented CSPRNG, so the nonce is an HMAC of
// the unique request id under the secret signing key: unpredictable without
// the key and never repeated.
async function loginRedirect(event, host) {
  const requestId = event.context.requestId;
  const keys = await signingKeys();
  const nonce = macOf(keys[0], NONCE_MAC_DOMAIN + "\n" + requestId);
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
  if (SAFE_METHODS.includes(request.method)) return false;
  const site = request.headers["sec-fetch-site"];
  if (site !== undefined && (site.value === "cross-site" || site.value === "same-site")) {
    return true;
  }
  const origin = request.headers.origin;
  return origin !== undefined && origin.value !== "https://" + host;
}

async function route(event) {
  const request = event.request;
  removeOverwrittenHeaders(request.headers);
  const host = viewerHost(request.headers);
  if (!host) return jsonReply(400, "Bad Request", "bad_request");
  request.headers["x-tunnel-host"] = { value: host };

  if (AUTH_ROUTES.includes(request.uri)) return request;

  const email = await verifiedEmail(request.cookies, host);
  if (!email) {
    return isNavigation(request.headers)
      ? loginRedirect(event, host)
      : jsonReply(401, "Unauthorized", "unauthenticated");
  }
  if (isCrossOrigin(request, host)) return jsonReply(403, "Forbidden", "forbidden");

  delete request.cookies[SESSION_COOKIE];
  delete request.cookies[NONCE_COOKIE];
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

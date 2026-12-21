#!/usr/bin/env node
// Regenerates spec/vectors/auth.json from docs/auth-tokens.md using only node:crypto, so neither the
// Auth Lambda nor the CloudFront Function can hide a bug in a vector. The keys are test-only constants.
// Usage: node spec/gen-auth-vectors.mjs
import { createHash, createHmac } from "node:crypto";
import { writeFileSync } from "node:fs";

const b64url = (buffer) => Buffer.from(buffer).toString("base64url");
const keyBytes = (label) => createHash("sha256").update(`tunnel-test-key:${label}`).digest();
const keys = {
  current: keyBytes("current"),
  previous: keyBytes("previous"),
  unknown: keyBytes("unknown"),
};

const DOMAINS = { session: "tunnel-session-v1", grant: "tunnel-grant-v1" };
const NOW = 1_800_000_000;
const HOST = "demo.t.example.test";
const EMAIL = "visitor@example.test";
const NONCE_COOKIE = b64url(keyBytes("nonce-cookie"));
const nonceHash = (cookie) => b64url(createHash("sha256").update(cookie, "ascii").digest());
const JTI = b64url(keyBytes("jti").subarray(0, 16));

const mac = (domain, payload, key) =>
  b64url(createHmac("sha256", key).update(`${domain}\n${payload}`).digest());
const encodePayload = (claims) => b64url(Buffer.from(JSON.stringify(claims), "utf8"));
const token = (kind, claims, key = keys.current, version = "v1") => {
  const payload = typeof claims === "string" ? claims : encodePayload(claims);
  return `${version}.${payload}.${mac(DOMAINS[kind], payload, key)}`;
};

const sessionClaims = (overrides = {}) => ({ e: EMAIL, h: HOST, x: NOW + 3600, ...overrides });
const grantClaims = (overrides = {}) => ({
  e: EMAIL,
  h: HOST,
  n: nonceHash(NONCE_COOKIE),
  x: NOW + 60,
  j: JTI,
  l: NOW + 12 * 3600,
  ...overrides,
});

const vectors = [];
const add = (name, verifyAs, tokenText, extra) =>
  vectors.push({
    name,
    verify_as: verifyAs,
    token: tokenText,
    request_host: HOST,
    now: NOW,
    ...(verifyAs === "grant" ? { nonce_cookie: NONCE_COOKIE } : {}),
    signed_with: "current",
    expect: "invalid",
    ...extra,
  });
const valid = (claims) => ({ expect: "valid", claims });

const session = sessionClaims();
const grant = grantClaims();

add("session_valid", "session", token("session", session), valid(session));
add("session_signed_with_previous_key", "session", token("session", session, keys.previous), {
  ...valid(session),
  signed_with: "previous",
});
add("session_unknown_key", "session", token("session", session, keys.unknown), {
  signed_with: "unknown",
});
add("session_wrong_host", "session", token("session", session), {
  request_host: "other.t.example.test",
});
add("session_expired", "session", token("session", sessionClaims({ x: NOW - 1 })));
add("session_expires_exactly_now", "session", token("session", sessionClaims({ x: NOW })));
{
  const good = token("session", session);
  const [version, payload, signature] = good.split(".");
  const flipped = (signature[0] === "A" ? "B" : "A") + signature.slice(1);
  add("session_bad_mac", "session", `${version}.${payload}.${flipped}`, { signed_with: "none" });
  add("session_truncated_two_segments", "session", `${version}.${payload}`, {
    signed_with: "none",
  });
  add("session_extra_segment", "session", `${good}.AAAA`, { signed_with: "none" });
  add("session_empty_mac", "session", `${version}.${payload}.`, { signed_with: "none" });
  const padded = `${payload}=`;
  add(
    "session_payload_not_base64url",
    "session",
    `${version}.${padded}.${mac(DOMAINS.session, padded, keys.current)}`,
  );
  add("session_mac_alphabet_plus", "session", `${version}.${payload}.${signature.slice(0, -1)}+`, {
    signed_with: "none",
  });
}
add("session_unknown_version", "session", token("session", session, keys.current, "v2"));
add("session_extra_json_key", "session", token("session", { ...session, extra: 1 }));
add("session_missing_json_key", "session", token("session", { e: EMAIL, h: HOST }));
add("session_x_is_string", "session", token("session", sessionClaims({ x: String(NOW + 3600) })));
add("session_x_is_fractional", "session", token("session", sessionClaims({ x: NOW + 3600.5 })));
add("session_email_is_number", "session", token("session", sessionClaims({ e: 7 })));
add(
  "session_uppercase_email",
  "session",
  token("session", sessionClaims({ e: "Visitor@Example.test" })),
);
add("session_payload_not_json", "session", token("session", b64url("not json")));
add("session_payload_json_array", "session", token("session", b64url("[1,2,3]")));
add(
  "session_key_order_swapped_is_valid",
  "session",
  token("session", { x: session.x, h: HOST, e: EMAIL }),
  valid(session),
);

add("grant_presented_as_session", "session", token("grant", grant), { signed_with: "current" });
add("session_presented_as_grant", "grant", token("session", session));

add("grant_valid", "grant", token("grant", grant), valid(grant));
add("grant_signed_with_previous_key", "grant", token("grant", grant, keys.previous), {
  ...valid(grant),
  signed_with: "previous",
});
add("grant_unknown_key", "grant", token("grant", grant, keys.unknown), { signed_with: "unknown" });
add("grant_nonce_mismatch", "grant", token("grant", grant), {
  nonce_cookie: b64url(keyBytes("other-nonce")),
});
{
  const missing = { ...vectors.at(-1) };
  delete missing.nonce_cookie;
  missing.name = "grant_nonce_cookie_missing";
  vectors.push(missing);
}
add("grant_wrong_host", "grant", token("grant", grant), { request_host: "other.t.example.test" });
add("grant_expired", "grant", token("grant", grantClaims({ x: NOW - 1 })));
add("grant_expires_exactly_now", "grant", token("grant", grantClaims({ x: NOW })));
add("grant_extra_json_key", "grant", token("grant", { ...grant, extra: 1 }));
add(
  "grant_missing_jti",
  "grant",
  token("grant", { e: EMAIL, h: HOST, n: grant.n, x: grant.x, l: grant.l }),
);
add(
  "grant_missing_login_expiry",
  "grant",
  token("grant", { e: EMAIL, h: HOST, n: grant.n, x: grant.x, j: JTI }),
);
add("grant_login_expiry_expired", "grant", token("grant", grantClaims({ l: NOW - 1 })));
add("grant_login_expiry_exactly_now", "grant", token("grant", grantClaims({ l: NOW })));
add(
  "grant_login_expiry_is_string",
  "grant",
  token("grant", grantClaims({ l: String(NOW + 3600) })),
);
add(
  "grant_login_expiry_before_grant_expiry",
  "grant",
  token("grant", grantClaims({ l: NOW + 30 })),
  valid(grantClaims({ l: NOW + 30 })),
);
add("grant_jti_is_number", "grant", token("grant", grantClaims({ j: 7 })));
add("grant_uppercase_email", "grant", token("grant", grantClaims({ e: "VISITOR@example.test" })));

const nonceHashes = [
  { name: "nonce_hash_of_fixed_cookie", cookie: NONCE_COOKIE, n: nonceHash(NONCE_COOKIE) },
  { name: "nonce_hash_of_short_cookie", cookie: "abc", n: nonceHash("abc") },
];

const file = {
  description:
    "Generated by spec/gen-auth-vectors.mjs; see docs/auth-tokens.md. Keys are base64 of test-only bytes.",
  keys: {
    current: keys.current.toString("base64"),
    previous: keys.previous.toString("base64"),
    unknown: keys.unknown.toString("base64"),
  },
  vectors,
  nonce_hashes: nonceHashes,
};

writeFileSync(
  new URL("./vectors/auth.json", import.meta.url),
  `${JSON.stringify(file, null, 2)}\n`,
);

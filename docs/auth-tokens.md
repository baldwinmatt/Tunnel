# Auth token and cookie formats

Shared contract between the Auth Lambda (`lambdas/auth`, signs and verifies Grants, signs Sessions) and the CloudFront viewer-request Function (`infra/functions`, verifies Sessions and issues the redirect to login). Both sides implement it independently, so `spec/vectors/auth.json` pins the exact bytes. Section numbers refer to `spec.md`.

## Signed tokens

`v1.<payload>.<mac>`

- `payload` is the base64url (no padding) encoding of compact UTF-8 JSON with the keys in the order listed below, no whitespace and no extra keys. Verifiers parse the JSON and accept any key order but reject unknown versions, missing keys, wrong types and extra keys.
- `mac` is the base64url (no padding) HMAC-SHA256 of `<domain>` + `\n` + `<payload>` (the payload exactly as it appears in the token, still base64url) under a key from the signing key set.
- `domain` separates the token kinds so one cannot be replayed as the other: `tunnel-session-v1` for a Session, `tunnel-grant-v1` for a Grant.
- Verification order: split on `.` into exactly three parts and check `v1` and the base64url alphabet; recompute the MAC with the current key, then the previous key if one exists; compare in constant time (no early exit on the first differing byte); only then decode and check the claims. A token that fails any step is simply invalid, with no distinguishing error to the caller.
- Times are Unix seconds (integers). A token is expired when `now >= x`. No clock-skew allowance.

## Session (`__Host-tunnel-session` cookie)

Payload keys in order: `e` (verified email, lowercase), `h` (exact Tunnel host the cookie was issued for, lowercase, no port), `x` (expiry).

- Cookie attributes: `Path=/; Secure; HttpOnly; SameSite=Lax`, no `Domain`. `Max-Age` is `x - now`.
- `x` equals the Grant's `l`, the login-host session's expiry, which is 12 hours after the Google login. No sliding refresh.
- The Function accepts the cookie only when the MAC is valid, `x` is in the future and `h` equals the request `Host` header (lowercased).

## Grant (query parameter `g` on `GET /_tunnel/grant`)

Payload keys in order: `e` (email), `h` (exact Tunnel host), `n` (nonce hash, see below), `x` (expiry, at most 60 s after issue), `j` (`jti`, 16 random bytes base64url, unique per Grant), `l` (expiry of the login-host session that authorised this Grant, Unix seconds).

- The Auth Lambda consumes `j` with a conditional DynamoDB write (`JTI#<jti>`, TTL 2 minutes after `x`). A second use fails the condition.
- Accepted only when the MAC is valid, `x` is in the future, `l` is in the future, `h` equals the request host, the `__Host-tunnel-nonce` cookie hashes to `n`, and `j` is consumed.
- The Session issued from a Grant has `x = l`, so every Session ends when the Google login's 12 hours end (the login-host session itself is issued with `x = now + 12 h` at the callback and never extended).

## Nonce

- Cookie `__Host-tunnel-nonce`: a 43-character base64url string the Visitor cannot predict, `Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=300`, no `Domain`. Set by the Function on a browser navigation without a valid Session and cleared by the grant route. cloudfront-js 2.0 has no random source, so the Function derives it as base64url(HMAC-SHA256(current key, `tunnel-nonce-v1\n` + request id)); the Auth Lambda treats the value as opaque.
- Nonce hash `n` = base64url (no padding) of SHA-256 over the cookie value's ASCII bytes.
- A second tab overwrites the first tab's nonce; the first tab's login then fails at the grant route and lands on the generic page (open question 8, accepted for v1).

## Redirects

- Function to login host (browser navigations only): `302 https://auth.t.<parent-domain>/login?return_to=<urlencoded https://<host><path+query>>&nh=<n>`. The parent domain comes from the Function's key-value store entry `parentDomain` or a build-time constant injected by CDK (the Function source in the repo carries no real value).
- Login host to Tunnel host after the Allow-list check: `302 https://<host>/_tunnel/grant?g=<Grant>&to=<urlencoded path+query>`. `to` follows spec 3.4 step 4: it must start with a single `/` (not `//`, not `/\`); anything else lands on the generic page.
- Logout: `GET /_tunnel/logout` on a Tunnel host clears `__Host-tunnel-session` (`Max-Age=0`, same attributes) and redirects to `/`.

## Signing key set

- Two slots, `current` and `previous`, each at least 32 random bytes. Verifiers accept either; signers use only `current`.
- Routine rotation: `previous := current; current := new`. Nobody is logged out. `tunnel revoke --all`: both slots replaced with new keys; every Session and Grant is invalid.
- Storage: the CloudFront KeyValueStore holds `current` and `previous` (base64 of the raw key bytes). The Function reads them with `cf.kvs()`, the Auth Lambda with `GetKey`, and the CLI writes them. A CDK custom resource creates both once with random values.

## Log rules

No log line may contain a token, a cookie, a query string or a key (spec 9).

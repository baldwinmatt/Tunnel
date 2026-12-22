# Tunnel

A personal authenticated tunnel on AWS. A Rust CLI serves a local Origin as a named Tunnel; allow-listed, signed-in Visitors reach it over the internet. Vocabulary is in [GLOSSARY.md](GLOSSARY.md); the build spec is [docs/spec.md](docs/spec.md).

## Layout

```
crates/    Rust workspace
infra/     CDK app (TypeScript)
lambdas/   bridge and auth (TypeScript)
pages/     static Visitor pages
spec/      golden vectors shared by the Rust and TypeScript codecs
deploy-check/  hand-run checks and capacity gate for a deployed stack
```

## Development

```
cargo fmt --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace
npm install
npm run format:check
npm run typecheck
npm test
```

## Operations

- [docs/runbooks.md](docs/runbooks.md): first deploy, login, names and visitors, the kill switch, ingress secret rotation, `revoke`, the concurrency check, log queries, alarms and teardown.
- [deploy-check/README.md](deploy-check/README.md): `deploy-check/run.sh` and `deploy-check/capacity.sh`, run by hand against your own stack.
- [docs/release-checklist.md](docs/release-checklist.md): browser fidelity fixture, manual steps and the first-deploy items.

## Deploy

Deploys are local only; CI has no AWS credentials.

1. Copy `deploy.config.example.json` to `infra/deploy.config.json` and fill in your own values. The file is gitignored. `-c key=value` overrides one run. `bridgeReservedConcurrency` defaults to 50 and `budgetAmountUsd` to 20.
2. Check the account has at least 150 unreserved Lambda concurrency (reserving 50 leaves the AWS-required 100): `aws lambda get-account-settings`. Request a quota increase if `UnreservedConcurrentExecutions` is below 150.
3. `cdk bootstrap` in `us-east-1` and in the home region, then `cdk deploy --all` from `infra/`. Three stacks deploy in order: `TunnelEdgeCert` (zone and certificate, `us-east-1`), `Tunnel` (home region) and `TunnelEdgeLogs` (access-log bucket and delivery, `us-east-1`). A real deploy needs `lambdas/bridge/src/handler.ts` (P6). First deploy: ACM validation completes only after the parent zone delegates to the new zone, which the stack writes.
4. With a `parentDomain` and `parentZoneName` both under `.test` (the example config), `cdk synth` needs no credentials: it uses a dummy account and parent zone and skips both guards, so never deploy from that output.

### Guardrails

Deployed with the `Tunnel` stack: the monthly Budget (default $20, alerts at 50% and 100%), one SNS topic with an email subscription to `budgetRecipient` that **does nothing until you confirm it**, alarms for bridge throttles and errors, and the IoT lifecycle-event rule (enabled). CloudFront standard logging v2 goes to a private bucket with a 30-day lifecycle in the `TunnelEdgeLogs` stack. Nothing acts on its own; every guardrail only notifies. See [docs/runbooks.md](docs/runbooks.md).

### Bridge ingress

The bridge Function URL has auth NONE, because Origin Access Control cannot sign request bodies. The only gate is the `x-tunnel-ingress` origin header, whose value CloudFormation resolves from the Secrets Manager secret (`{"current": …, "previous": …}`). No other path to the Function URL is safe: anyone who learns the URL can start invocations, which the bridge rejects without the header.

The header value is a Secrets Manager dynamic reference in a CloudFront origin custom header. **UNVERIFIED until the first deploy**: the docs do not say CloudFormation accepts it for this property. If it refuses, use the fallback in the build spikes: generate the value in the stack, store it in Secrets Manager for the bridge, and pass the same value to CloudFront.

Rotation: write the old `current` into `previous`, set a new `current`, set `ingressSecretVersion` in `deploy.config.json` (or `-c ingressSecretVersion=<new id>`) to a new value so CloudFormation re-resolves the reference, and redeploy. Later, delete the `previous` key. Never blank it: an empty `previous` would match an empty header.

### Edge Function and signing keys

The viewer-request Function (`infra/functions/viewer-request.js`, cloudfront-js-2.0, under 10 KB) verifies the Session on every Tunnel request and removes every inbound identity and proxy header before setting its own. It fails closed: any error, or an unusable `current` key, answers 503 and never forwards. Only `/_tunnel/grant`, `/_tunnel/logout` and the exact prefix `/_tunnel/assets/` skip the Session check; the assets behaviour has the pages bucket as its only origin, so those requests can never reach the bridge. The Tunnel domain is injected at synth time.

The Auth (login host) distribution has its own small Function (`infra/functions/auth-viewer-request.js`). It removes the same headers and answers a generic 404 for every path under `/_tunnel/` except `/_tunnel/assets/`, so `/_tunnel/grant` and `/_tunnel/logout` exist on Tunnel hosts only. The Auth Lambda therefore never sees those paths on the login host and receives no `x-tunnel-*` headers there; it takes the login host from `LOGIN_HOST`.

The HMAC keys `current` and `previous` live only in the CloudFront KeyValueStore (stack output `SigningKeyStoreArn`). A custom resource fills empty slots with random values generated inside its Lambda on Create and on Update, so a replaced store is repopulated, a live key is never overwritten, and no key is in the template, the repository, logs or Lambda environment. Delete does nothing; deleting the stack deletes the store. Rotation and `tunnel revoke --all` are CLI operations.

Check on the first deploy (none of this can be verified offline):

- Store updates propagate to the edge eventually; measure the delay after a rotation.
- The Function reads the store with `cf.kvs()` and no id; confirm CDK's association binds it.
- The Function uses `require("crypto")`, `require("cloudfront")` and `require("buffer")`, and derives the login nonce from an HMAC because no CSPRNG is documented for the runtime; confirm all three load on a test event.
- Query string encoding. Send a navigation without a Session to `/?a=%26&b=%23&c=%3D&d=%2B&e=%20&f=+&debug` and read the `return_to` parameter of the redirect (decode it once). Expected if the runtime hands over raw values: `https://<host>/?a=%26&b=%23&c=%3D&d=%2B&e=%20&f=+&debug`, and nothing to change. If it hands over decoded values, `return_to` shows `a=&`, `b=#`, `c==`, `d=+`, `e= `, and `f=` with a space; then change `queryComponent` in `viewer-request.js` to `encodeURIComponent`, which gives `%26 %23 %3D %2B %20 %20`. A `+` that arrives as a space is the decoded-form signature for `f`. A valueless parameter must stay `debug`.
- The Auth origin header uses the same Secrets Manager reference as the bridge (see above); if CloudFormation refuses it for the Auth origin it will refuse it for both.
- `signature-v4a` and the KeyValueStore client are bundled into the seeding Lambda (a test bundles it with esbuild); confirm the custom resource succeeds on the first deploy.

## Login

The CLI logs in with Google through the stack's Cognito user pool. Cognito's identity pool maps only the Owner's verified `email` to an AWS role; any other Google account gets no credentials.

**Before the first deploy** (the stack reads a secret that must already exist):

1. In the Google Cloud console, create an OAuth client of type "Web application". The redirect URI it needs, `https://<login domain>/oauth2/idpresponse`, uses the `CognitoLoginDomain` stack output, which exists only after the first deploy: add the URI then.
2. Store the client in Secrets Manager in the home region, as JSON, under the name `tunnel/google-oauth`: `{"clientId": "...", "clientSecret": "..."}`.

**Commands**

- `tunnel init --outputs <file>` writes `~/.config/tunnel/config.toml` (mode `0600`, no secrets) from `cdk deploy --outputs-file <file>`. Without `--outputs` it asks for each value on stdin. Keys: `region`, `domain`, `login_domain`, `client_id`, `user_pool_id`, `identity_pool_id`, `iot_endpoint`, `table`, `signing_key_store_arn`, and an optional `profile`.
- Every command reads that file; a flag (`--table`, `--region`, ...) or its `TUNNEL_*` variable overrides the file key by key. Flags go after the port or the subcommand. A key a command needs and cannot find is named in the error.
- `tunnel login` opens the browser, completes authorization-code login with PKCE on `http://localhost:53682/callback` (the listener answers on both `127.0.0.1` and `[::1]`), and stores the refresh token (valid 30 days). If the port is busy it says so and stops.
- `tunnel status` prints the login state, then (when logged in or using `--profile`) the registry check, the kill switch, the online Tunnels and an HTTPS `HEAD` of `https://<domain>/`, expecting a redirect to the login host or the generic 404 page. It never prints a token.
- `tunnel <port>` takes AWS credentials from the login (`--profile` uses that AWS profile instead). It claims the name, then serves until Ctrl-C. `--name <n>` serves that name (lowercased; it must already follow the name rules), `--random` claims a random `adjective-noun-xxxx` name, and with neither the name comes from the current directory. A name the Owner already holds is served as it is. If another CLI holds the name with a live lease, the command says its state and the seconds left on the lease and stops; `--takeover` overwrites that CLI's presence, and it exits as displaced. `-v` traces frames.
- `tunnel names ls` lists claimed names with state and lease. `tunnel names release <name>` deletes the name and its visitor list; it refuses a name with a live lease unless `--force`, which also ends the CLI serving it. Allow-list entries stay.
- `tunnel allow add|rm <email>`, `tunnel allow ls`; `tunnel visitors add|rm <email> [--name <n>]`, `tunnel visitors ls [--name <n>]`. Emails are trimmed and lowercased. `visitors add` also adds the person to the Allow-list, and claims the name if it is not claimed yet. `allow rm` removes the person from the Allow-list and from every Tunnel's visitors in one transaction (above 99 Tunnels, in batches with the Allow-list entry last; run it again after a failure). Their Session stays valid until it expires but opens nothing.
- `tunnel revoke --rotate` is the routine rotation (`previous := current`, `current := new`; nobody is logged out). `tunnel revoke --all` replaces both signing keys, so every Session and Grant becomes invalid once the edge and the Auth Lambda (which caches keys for up to 60 s) pick up the new keys. Both write the KeyValueStore in one `UpdateKeys` with `IfMatch`, retry once on a conflict, and never print a key. The Owner role holds `DescribeKeyValueStore`, `GetKey` and `UpdateKeys` on that store only.
- Leases and `names release` compare against this machine's clock, so keep it in sync (a skewed clock can misjudge a live lease).
- Exit codes: `0` success, `1` failure, `2` usage error, `3` login required (no login or an expired refresh token; run `tunnel login`).
- A rejected or expired refresh token ends the run with "run `tunnel login`". A Google account other than the Owner's is refused by a Cognito Pre Token Generation trigger before any token is issued; `tunnel login` then says "this account is not allowed to use this Tunnel".
- After the first credentials the CLI attaches the stack's IoT policy (`TunnelCliPolicy`) to the Cognito identity; IoT Core checks that policy as well as the role's IAM policy.

**Unverified until the first deploy** (none of it can be checked offline): the Pre Token Generation V1_0 trigger on the user pool's feature plan, its SSM read of the CLI client id, the exact error Cognito returns to the CLI when the trigger refuses, `http://localhost` as the registered callback, and `iot:AttachPolicy` with Resource `*` (the Owner role's only such action: it cannot list or detach, and the CLI always attaches `TunnelCliPolicy`). AWS lists no policy resource type for it, so the deployed check must confirm the attach works and that a login is not denied.

**Also unverified until a deploy** (registry and key commands): `UpdateKeys` signed with SigV4A by the Cognito role's credentials, that a stale `IfMatch` is answered with a `ValidationException` whose message starts "Pre-Condition failed" (the CLI treats it as a conflict), that the KeyValueStore ETag from `DescribeKeyValueStore` is the one `UpdateKeys` wants, DynamoDB's 100-item `TransactWriteItems` limit and its IAM (per-item `PutItem`/`UpdateItem`/`DeleteItem` on the table), and what `HEAD https://<domain>/` returns (`tunnel status` expects a redirect to the login host or the generic 404).

The refresh token lives in the OS keychain. If the keychain cannot be used (no secret service on a headless Linux box, for instance), it is kept in `~/.config/tunnel/credentials.json` with mode `0600` and the CLI warns at login. While that file exists it is the current login; a later successful keychain save removes it. ID and access tokens and the AWS credentials are never written to disk.

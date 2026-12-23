# Deploy

Deploys are local only; CI has no AWS credentials. The ordered procedure (prerequisites, Google secret, bootstrap, first deploy, teardown) is [First deploy in runbooks.md](runbooks.md#first-deploy); this page holds the deploy facts that procedure relies on.

## Configuration

1. Copy `deploy.config.example.json` to `infra/deploy.config.json` and fill in your own values. The file is gitignored. `-c key=value` overrides one run. `bridgeReservedConcurrency` defaults to 50 and `budgetAmountUsd` to 20.
2. Check the account has at least 150 unreserved Lambda concurrency (reserving 50 leaves the AWS-required 100): `aws lambda get-account-settings`. Request a quota increase if `UnreservedConcurrentExecutions` is below 150.
3. `cdk bootstrap` in `us-east-1` and in the home region, then `cdk deploy --all` from `infra/`. Three stacks deploy in order: `TunnelEdgeCert` (zone and certificate, `us-east-1`), `Tunnel` (home region) and `TunnelEdgeLogs` (access-log bucket and delivery, `us-east-1`). First deploy: ACM validation completes only after the parent zone delegates to the new zone, which the stack writes.
4. With a `parentDomain` and `parentZoneName` both under `.test` (the example config), `cdk synth` needs no credentials: it uses a dummy account and parent zone and skips both guards, so never deploy from that output.

## Guardrails

Deployed with the `Tunnel` stack: the monthly Budget (default $20, alerts at 50% and 100%), one SNS topic with an email subscription to `budgetRecipient` that **does nothing until you confirm it**, alarms for bridge throttles and errors, and the IoT lifecycle-event rule (enabled). CloudFront standard logging v2 goes to a private bucket with a 30-day lifecycle in the `TunnelEdgeLogs` stack. Nothing acts on its own; every guardrail only notifies. See [docs/runbooks.md](docs/runbooks.md).

## Bridge ingress

The bridge Function URL has auth NONE, because Origin Access Control cannot sign request bodies. The only gate is the `x-tunnel-ingress` origin header, whose value CloudFormation resolves from the Secrets Manager secret (`{"current": …, "previous": …}`). No other path to the Function URL is safe: anyone who learns the URL can start invocations, which the bridge rejects without the header.

The header value is a Secrets Manager dynamic reference in a CloudFront origin custom header. **UNVERIFIED until the first deploy**: the docs do not say CloudFormation accepts it for this property. If it refuses, generate the value in the stack, store it in Secrets Manager for the bridge, and pass the same value to CloudFront.

Rotation is in [runbooks.md](runbooks.md#ingress-secret-rotation).

## Edge Function and signing keys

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


# Tunnel

A personal authenticated tunnel on AWS. A Rust CLI serves a local Origin as a named Tunnel; allow-listed, signed-in Visitors reach it over the internet. Vocabulary is in [GLOSSARY.md](GLOSSARY.md); the build spec is [docs/spec.md](docs/spec.md).

## Layout

```
crates/    Rust workspace
infra/     CDK app (TypeScript)
lambdas/   bridge and auth (TypeScript)
pages/     static Visitor pages
spec/      golden vectors shared by the Rust and TypeScript codecs
```

## Development

```
cargo fmt --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace
npm install
npm run format:check
npm run typecheck
npm test
```

## Deploy

Deploys are local only; CI has no AWS credentials.

1. Copy `deploy.config.example.json` to `infra/deploy.config.json` and fill in your own values. The file is gitignored. `-c key=value` overrides one run. `bridgeReservedConcurrency` defaults to 50 and `budgetAmountUsd` to 20.
2. Check the account has at least 150 unreserved Lambda concurrency (reserving 50 leaves the AWS-required 100): `aws lambda get-account-settings`. Request a quota increase if `UnreservedConcurrentExecutions` is below 150.
3. `cdk bootstrap` in `us-east-1` and in the home region, then `cdk deploy --all` from `infra/`. A real deploy needs `lambdas/bridge/src/handler.ts` (P6) and `lambdas/auth/src/handler.ts` (P8), or synth throws. First deploy: ACM validation completes only after the parent zone delegates to the new zone, which the stack writes.
4. With a `parentDomain` and `parentZoneName` both under `.test` (the example config), `cdk synth` needs no credentials: it uses a dummy account and parent zone and skips both guards, so never deploy from that output.

### Skeleton limits

- The Auth Lambda is wired (login host, `/_tunnel/grant`, `/_tunnel/logout`) but its Cognito settings (`COGNITO_DOMAIN`, `COGNITO_CLIENT_ID`) arrive with P10; `tunnel init` outputs omit the user pool, app client, login domain and identity pool until then.
- The Budget, SNS topic, alarms and CloudFront logging are not deployed yet, so **no cost alert exists**. Watch the bill by hand until they land.
- The IoT lifecycle-event rule is created disabled.

### Bridge ingress

The bridge Function URL has auth NONE, because Origin Access Control cannot sign request bodies. The only gate is the `x-tunnel-ingress` origin header, whose value CloudFormation resolves from the Secrets Manager secret (`{"current": …, "previous": …}`). No other path to the Function URL is safe: anyone who learns the URL can start invocations, which the bridge rejects without the header.

The header value is a Secrets Manager dynamic reference in a CloudFront origin custom header. **UNVERIFIED until the first deploy**: the docs do not say CloudFormation accepts it for this property. If it refuses, use the fallback in the build spikes: generate the value in the stack, store it in Secrets Manager for the bridge, and pass the same value to CloudFront.

Rotation: write the old `current` into `previous`, set a new `current`, set `ingressSecretVersion` in `deploy.config.json` (or `-c ingressSecretVersion=<new id>`) to a new value so CloudFormation re-resolves the reference, and redeploy. Later, delete the `previous` key. Never blank it: an empty `previous` would match an empty header.

### Edge Function and signing keys

The viewer-request Function (`infra/functions/viewer-request.js`, cloudfront-js-2.0, under 10 KB) verifies the Session on every Tunnel request and overwrites the identity headers; the Tunnel domain is injected at synth time. It fails closed: any error, or a failed key-store read, answers 503 and never forwards.

The HMAC keys `current` and `previous` live only in the CloudFront KeyValueStore stack output `SigningKeyStoreArn`. A custom resource creates both once on the first deploy, with random values generated inside its Lambda, so no key is in the template, the repository, logs or Lambda environment. Updates and later deploys never touch them; rotation and `tunnel revoke --all` are CLI operations. Deleting the stack deletes the store.

Check on the first deploy (none of this can be verified offline):

- Store updates propagate to the edge eventually; measure the delay after a rotation.
- The Function reads the store with `cf.kvs()` and no id; confirm CDK's association binds it.
- The Function uses `require("crypto")`, `require("cloudfront")` and `require("buffer")`, and derives the login nonce from an HMAC because no CSPRNG is documented for the runtime; confirm all three load on a test event.
- Confirm how the runtime presents query string values (raw or decoded) with a `%26` in a value, since `return_to` is rebuilt from them.
- The Auth origin header uses the same Secrets Manager reference as the bridge (see above); if CloudFormation refuses it for the Auth origin it will refuse it for both.

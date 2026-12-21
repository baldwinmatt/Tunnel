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
3. `cdk bootstrap` in `us-east-1` and in the home region, then `cdk deploy --all` from `infra/`. First deploy: ACM validation completes only after the parent zone delegates to the new zone, which the stack writes.
4. With a `parentDomain` under `.test` (the example config), `cdk synth` needs no credentials: it uses a dummy account and parent zone, so never deploy from that output.

### Skeleton limits

- **Auth is an INSECURE STUB.** The viewer-request Function (`infra/functions/viewer-request-stub.js`) only checks that a `__Host-tunnel-session` cookie exists and trusts the `email` in its payload without verifying any signature. Anyone who can set that cookie is any user. Use it only with a cookie you mint yourself (`base64url({"email":"you@…"}) + "." + anything`), and replace it with the real Function (P9) before the deployment is reachable by others.
- The auth host serves static pages only. The `/_tunnel/grant` and `/_tunnel/logout` Auth Lambda origins arrive with P8; Cognito and the identity pool with P10. Until then `tunnel init` outputs omit the user pool, app client, login domain and identity pool.
- The IoT lifecycle-event rule is created disabled.

### Bridge ingress

The bridge Function URL has auth NONE, because Origin Access Control cannot sign request bodies. The only gate is the `x-tunnel-ingress` origin header, whose value CloudFormation resolves from the Secrets Manager secret (`{"current": …, "previous": …}`). No other path to the Function URL is safe: anyone who learns the URL can start invocations, which the bridge rejects without the header.

Rotation: put the old `current` into `previous`, set a new `current`, then redeploy so CloudFront picks up the new header value. Later, clear `previous`. CloudFormation re-reads a dynamic reference only when the template changes; if the redeploy shows no change to the distributions, change the reference's version id.

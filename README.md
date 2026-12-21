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
npm install && npm test
```

## Deploy

Deploys are local only; CI has no AWS credentials.

1. Copy `deploy.config.example.json` to `infra/deploy.config.json` and fill in your own values. The file is gitignored.
2. Bootstrap both regions, create the Google OAuth secret, then `cdk deploy --all`.

_Detailed steps and the secret-rotation runbook are added with the infra package._

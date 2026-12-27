# Tunnel

A personal authenticated tunnel on AWS. A Rust CLI serves a local Origin as a named Tunnel; allow-listed, signed-in Visitors reach it over the internet. One Owner, near-zero idle cost, infrastructure in AWS CDK.

## Quick start

1. Install and run the gates:

   ```
   npm ci
   npm run format:check && npm run typecheck && npm test
   cargo fmt --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace
   ```

2. Deploy from your own machine. Copy `deploy.config.example.json` to `infra/deploy.config.json` (your own values; gitignored), then follow [docs/runbooks.md](docs/runbooks.md#first-deploy).
3. Run `tunnel init --outputs <file>`, `tunnel login`, then `tunnel <port>`.

Downloads are capped at 10 MB: [docs/known-limits.md](docs/known-limits.md).

## Agent skill

[.claude/skills/tunnel](.claude/skills/tunnel/SKILL.md) teaches a coding agent to serve a port, manage who gets in and diagnose failures. It needs `tunnel` on your `PATH` (`cargo install --path crates/tunnel-cli`) and configured as in the quick start.

Claude Code loads it by itself when run inside this repository. To use it from your other projects, link it into your personal skills from the repository root:

```
mkdir -p ~/.claude/skills
ln -s "$PWD/.claude/skills/tunnel" ~/.claude/skills/tunnel
```

A link follows `git pull`. Other agents that read `SKILL.md` files can use the same folder from their own skills directory.

## License

Apache-2.0; see [LICENSE](LICENSE).

## Layout

```
crates/        Rust workspace: CLI, protocol, test kit
infra/         CDK app
lambdas/       bridge, auth, lifecycle, codec
pages/         static Visitor pages
spec/          golden vectors shared by the Rust and TypeScript codecs
deploy-check/  hand-run checks and capacity gate for a deployed stack
tests/         end-to-end and shared-broker tests
```

## Docs

| Document | Holds |
| --- | --- |
| [docs/how-tunnel-works.svg](docs/how-tunnel-works.svg) | one-page picture of how Tunnel works |
| [GLOSSARY.md](GLOSSARY.md) | vocabulary |
| [docs/spec.md](docs/spec.md) | the build spec |
| [docs/deploy.md](docs/deploy.md) | configuration, guardrails, bridge ingress, edge Function and signing keys |
| [docs/cli.md](docs/cli.md) | login and every CLI command |
| [.claude/skills/tunnel/SKILL.md](.claude/skills/tunnel/SKILL.md) | agent skill: serve a port, manage visitors, diagnose |
| [docs/runbooks.md](docs/runbooks.md) | Owner procedures: first deploy, kill switch, rotation, logs, teardown |
| [deploy-check/README.md](deploy-check/README.md) | the checks and capacity gate run against a deployed stack |
| [docs/release-checklist.md](docs/release-checklist.md) | release gate and first-deploy items |
| [docs/known-limits.md](docs/known-limits.md) | the 10 MB cap and other platform limits |
| [SECURITY.md](SECURITY.md) | how to report a vulnerability |
| [docs/auth-tokens.md](docs/auth-tokens.md), [docs/registry-schema.md](docs/registry-schema.md) | token and registry reference |
| [spec/README.md](spec/README.md) | golden vectors and the drift rule |

## Instructions for agents

Open these when their trigger fires:

- Naming a concept or choosing a word: [GLOSSARY.md](GLOSSARY.md).
- Changing behaviour of the CLI, bridge, auth or wire protocol: the matching section of [docs/spec.md](docs/spec.md).
- Changing a frame, head or token format: [spec/README.md](spec/README.md).
- Touching `infra/`, deploy configuration or the edge Function: [docs/deploy.md](docs/deploy.md).
- Adding or changing a CLI command: [docs/cli.md](docs/cli.md), then [.claude/skills/tunnel/SKILL.md](.claude/skills/tunnel/SKILL.md).
- Adding or changing a hand-run check: [deploy-check/README.md](deploy-check/README.md) and [docs/release-checklist.md](docs/release-checklist.md).
- Reporting a limit a user hit: [docs/known-limits.md](docs/known-limits.md).
- Triage, tickets or domain docs: [AGENTS.md](AGENTS.md).

Finish a change in this order:

1. Run `npm run format:check`, `npm run typecheck` and `npm test`; each exits 0.
2. Run `cargo fmt --check`, `cargo clippy --workspace --all-targets -- -D warnings` and `cargo test --workspace` when `crates/` changed; each exits 0.
3. Run `node spec/check-drift.mjs` when `spec/` or a codec changed; it exits 0.
4. Run `git grep -nIiE '<your domain>|<your region>|<your email>'` with your own values; it prints nothing. Tracked files carry only the placeholders `example.test`, `owner@example.test`, `example-region-1` and `123456789012`.
5. Update the one document that owns the changed fact; every other document links to it.
6. Commit with a message that says why; the diff already says what.

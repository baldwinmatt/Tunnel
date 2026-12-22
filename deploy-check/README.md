# Deployed checks and capacity gate

Spec section 10, layer 4, as scripts you run by hand against your own deployed stack. Nothing here runs in CI and nothing in this repository ever calls AWS on its own. The CLI and the checks use your AWS profile and your Owner login.

```
deploy-check/run.sh [--only <area>]... [--yes] [--slow] [--list]
deploy-check/capacity.sh
node --no-warnings --experimental-transform-types deploy-check/main.ts outputs <outputs.json>
```

## Set up

1. Deploy (see [docs/runbooks.md](../docs/runbooks.md)) and `cargo build --release -p tunnel-cli`.
2. `cp deploy-check/env.example deploy-check/env.local` and fill in your own values. `env.local` is gitignored. `main.ts outputs <file>` prints the values that come from `cdk deploy --outputs-file <file>`; it merges the outputs of all three stacks (`BridgeFunctionName`, `BridgeFunctionUrl`, `BridgeLogGroupName`, `AuthLogGroupName`, `TunnelDistributionId`, `AlarmTopicArn`, `AccessLogBucketName`, among others). Fill in by hand any it does not find.
3. Run `tunnel login`, then sign in to `https://<TUNNEL_NAME>.<TUNNEL_DOMAIN>/` in a browser and copy the `__Host-tunnel-session` cookie value into `SESSION_COOKIE`. It lasts 12 hours. For the authorization checks, sign a second Allow-list-able Google account in to the same host and fill `VISITOR_EMAIL` and `VISITOR_SESSION_COOKIE`.

`run.sh` without `env.local` stops with an explanation before anything else happens, and refuses a file that still holds the template's placeholders.

## How a run works

Each check prints `PASS`, `FAIL`, `SKIP` or `MANUAL` with a one-line reason. The exit status is 1 if any check failed, otherwise 0. A matrix is written to `deploy-check/results/<timestamp>.md` (gitignored). Session cookies, tokens and keys are redacted from everything printed or recorded; do not paste raw results that you have edited.

- **SKIP**: a setting the check needs is missing (the reason names it), or the check is slow and `--slow` was not given. `--slow` includes `ingress.secret-rotation`, which asks before it starts.
- **MANUAL**: the check needs a browser or a Google login. The instructions print and the script waits: `y` records PASS, `n` records FAIL, Enter leaves it MANUAL. Without a terminal, manual checks stay MANUAL.
- Steps that change the deployed stack (kill switch, secret rotation, `names release --force`) ask first. `--yes` answers for you.

The scripts start a local fixture Origin (`fixture/origin.ts`) and the real CLI serving it on `TUNNEL_NAME`, once, and stop both at the end. The takeover checks start further CLIs on the same name. Because the Session cookie is bound to one host, every scripted check uses that one name.

## Areas

| `--only` | Scripted | Manual |
|---|---|---|
| `baseline` | claim and online, 200 with identity, stranger redirected, SSE, 5 MB intact, offline page | Google login in a browser |
| `ingress` | no or wrong secret refused (direct Function URL), 4 MB POST and PUT, 413 above, 60 s origin timeout in the distribution, bridge 504 at about 50 s; `--slow`: secret rotation (below) | |
| `edge-errors` | Origin 429, 502, 503 pass through, busy page with `Retry-After: 2` for the 9th request | throttling |
| `grant-session` | forged Grant refused, hostile `return_to` values | replayed, wrong-host and missing-nonce Grants (need a real Grant) |
| `hostile-origins` | `Set-Cookie` with Domain or `__Host-tunnel` dropped, Session hidden from the Origin, forged `X-Tunnel-User` overwritten, cross-site and same-site POSTs rejected | cookie tossing against a sibling host |
| `streams` | quiet SSE past 60 s, tab close cancels the Origin request, mid-body cut, slow viewer, declared and streamed 180 MB limit; `--slow`: the 880 s clean cut and the streamed 180 MB case | |
| `logs` | request markers searched in the bridge log, the Auth Lambda log and the CloudFront log via `aws logs` and `aws s3` | |
| `iot-codecs` | `iot-probe.ts` publishes a request on the real topics and decodes the Rust CLI's reply with the Node codec | |
| `authz-changes` | `visitors rm`, `allow rm` (run twice), `names release --force`: new requests refused, open streams cancelled within 45 s | an `allow rm` interrupted midway |
| `takeover` | displaced CLI exits naming the cause, no new requests reach it, late disconnect leaves the presence ready, force-release then reclaim | |
| `kill-switch` | engage, verify, resume (the resume commands always run) | |
| `browser-fidelity` | | the fixture page; see [docs/release-checklist.md](../docs/release-checklist.md) |

`--list` prints the check ids without needing `env.local`.

### The secret rotation check

`ingress.secret-rotation` runs the whole "Ingress secret rotation" runbook and needs `--slow`, `SESSION_COOKIE`, `BRIDGE_FUNCTION_NAME` and `BRIDGE_FUNCTION_URL`. It takes about 15 minutes and redeploys the `Tunnel` stack with `infra/deploy.config.json`; the AWS profile in `env.local` needs `secretsmanager:PutSecretValue` on the ingress secret and the permissions of `cdk deploy` (CloudFormation and the roles CDK assumes). It confirms first (`--yes` answers for you), then:

1. writes `{current: <new>, previous: <old current>}` to the ingress secret (through a private temporary file, so no secret is in a process argument or in any output);
2. waits out the bridge's 5 minute secret cache (plus a margin), so every warm bridge holds the new pair before CloudFront sends the new value;
3. runs `cdk deploy Tunnel -c ingressSecretVersion=<VersionId>` from `infra/`, printing CDK's progress, then checks that a Visitor request works, the old secret still reaches the bridge, and a wrong one gets 403;
4. removes `previous`, waits out the cache again, and checks that the old secret now gets 403 while the new one and a Visitor request still work.

The direct Function URL calls send a placeholder `x-tunnel-user` and no `x-tunnel-host`: an accepted secret gets the bridge's offline page (404) and a refused one the plain 403.

`previous` is dropped only after the redeploy has finished. If the run fails or is interrupted before that, the secret holds both values, so CloudFront and the bridge still agree; the check prints the commands to finish by hand. The manual procedure stays in [docs/runbooks.md](../docs/runbooks.md) as the reference and fallback.

### The IoT codec check

`iot-probe.ts` connects to the IoT endpoint with `br_`-prefixed client id and your AWS credentials (exported from your profile into the child's environment, never argv), subscribes to a fresh `t/v1/<name>/s/<stream id>`, publishes `REQ_HEAD` and `END` for `GET /echo` to `t/v1/<name>/g/<generation>/req` (the generation is read from the registry), and verifies with `@tunnel/codec` that the Rust CLI's reply is `ACK`, `RES_HEAD`, `DATA` and `END` with every sequence number present. Your profile must be allowed `iot:Connect` on `client/br_*` and publish and subscribe on the Tunnel topics; an administrator profile is. To run it alone: `deploy-check/run.sh --only iot-codecs`.

## Capacity gate

`deploy-check/capacity.sh` runs scenarios (a) to (d) at the launch cap and prints PASS or FAIL for each, with the on-failure ladder when one fails; the report goes to `deploy-check/results/capacity-<timestamp>.md`. It takes about 12 minutes and needs `SESSION_COOKIE`.

| Scenario | What it does |
|---|---|
| (a) | 2 simultaneous 4 MB uploads with a short request every 500 ms |
| (b) | 6 simultaneous 5 MB downloads |
| (c) | 6 SSE streams for 5 minutes (an event every 3 s, so "no stall over 5 s" is measurable) with short-request latency measured |
| (d) | 1 slow viewer (about 50 KB/s) and 7 healthy 10 MB downloads, then a 9th request |

Pass: no stall over 5 s between chunks of a healthy stream; zero seq gaps or silent drops; the 9th request is rejected with busy within 1 s (scenario (d)); short-request p95 under 1 s in (c). "Seq gaps" is measured from outside: any body that arrives short, corrupted (digest differs) or ends in error, plus any warning the CLI prints under a request. The slow viewer is not held to the stall rule.

## Tests

The logic that decides pass or fail (argument parsing, result rendering, redaction, reply matching, capacity statistics, registry and log parsing, probe frame verification, the kill-switch commands) lives in `lib/` and runs offline under `npm test`, as do the fixture Origin and checks that every script parses, nothing here holds a personal value, and `run.sh` refuses to start without a real `env.local` and makes no AWS call. The check bodies in `checks/` run only against a deployed stack.
